// A finished match can be edited until the tournament is completed. In a knockout, not once a later round has a result.
function canEditResult(tournament, round, match) {
  if (tournament.status !== "in_progress" || match.status !== "completed") return false;
  if (tournament.format === "ladder") return false;
  const last = tournament.rounds.at(-1);
  if (tournament.format === "skills_draw") return round.number === last?.number;
  if (round.stage === "league" && tournament.rounds.some((other) => other.stage === "playoff" && other.status !== "waiting")) return false;
  if (!["single_elimination", "reseeded_knockout"].includes(tournament.format) && round.stage !== "playoff") return true;
  return !tournament.rounds.some((later) => later.number > round.number &&
    later.matches.some((entry) => entry.status === "completed" || entry.scoreA > 0 || entry.scoreB > 0));
}

// Live scoreboard for a tournament match or a regular game. Club members score; everyone else watches.
function createMatchBoard({ requestApi, post, notify, onError, onClose }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $("matchDialog");
  let current = null; // { tournamentId, matchId } or { gameId }
  let view = null;
  let timer;
  let request = 0;
  let busy = false;

  const isWon = (match) => Math.max(match.scoreA, match.scoreB) >= 11 && Math.abs(match.scoreA - match.scoreB) >= 2;
  const baseUrl = () => current.gameId
    ? `/api/casual/${current.gameId}`
    : `/api/tournaments/${current.tournamentId}/matches/${current.matchId}`;

  function render() {
    const { match, live, canScore } = view;
    const won = isWon(match);
    const leader = match.scoreA > match.scoreB ? match.teamA : match.teamB;
    $("matchTitle").textContent = view.title;
    $("matchState").textContent = view.finished ? (match.forfeit ? "Walkover" : "Final") : won ? "Game over" : live ? "Live" : "Not started";
    $("matchHint").textContent = `${view.subtitle} · game to 11, win by 2`;
    for (const side of ["A", "B"]) {
      const team = match[`team${side}`];
      $(`matchTeam${side}`).textContent = team.name;
      $(`matchPlayers${side}`).textContent = (team.lineup ?? team.players).join(" / ");
      $(`matchScore${side}`).textContent = match[`score${side}`];
      $(`serving${side}`).style.visibility = live && !won && match.serving === (side === "A" ? 0 : 1) ? "visible" : "hidden";
    }
    $("scoreControls").hidden = !(canScore && live);
    for (const button of dialog.querySelectorAll("[data-delta]")) {
      button.disabled = button.dataset.delta === "1" ? won : match[`score${button.dataset.side.toUpperCase()}`] === 0;
    }
    $("matchEdit").hidden = !view.canEdit;
    $("matchFinish").hidden = !won;
    $("matchFinish").textContent = won ? `Confirm ${leader.name} as winner` : "";
    const walkover = $("matchForfeit");
    walkover.hidden = !(canScore && live);
    // Only rebuild when the teams change, so an open list is not reset by a refresh.
    const key = `${match.teamA.name}|${match.teamB.name}`;
    if (walkover.dataset.teams !== key) {
      walkover.dataset.teams = key;
      walkover.replaceChildren(new Option("Walkover / forfeit…", ""),
        new Option(`${match.teamA.name} wins (other side forfeits)`, "a"),
        new Option(`${match.teamB.name} wins (other side forfeits)`, "b"));
    }
    $("deleteGame").hidden = !(current.gameId && view.canDelete);
    $("saveToProfile").hidden = !(current.gameId && view.finished);
    $("saveToProfile").disabled = view.saved === true;
    $("saveToProfile").textContent = view.saved ? "✓ Saved to profile" : "Save to my profile";
  }

  async function loadGame(gameId) {
    const game = await requestApi(`/api/casual/${gameId}`);
    const side = (players) => ({ name: players.join(" & "), players: [] });
    return {
      title: "Regular game",
      subtitle: new Date(game.createdAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }),
      live: !game.finished,
      finished: game.finished,
      canScore: true,
      saved: game.saved,
      canDelete: game.canDelete,
      match: { ...game, teamA: side(game.teamA), teamB: side(game.teamB) }
    };
  }

  async function loadTournamentMatch(tournamentId, matchId) {
    const tournament = await requestApi(`/api/home/tournaments/${tournamentId}`);
    for (const round of tournament.rounds) {
      const match = round.matches.find((entry) => entry.id === matchId);
      if (match?.teamA && match.teamB) {
        return {
          title: `${round.label} · Match ${match.number}`,
          subtitle: tournament.name,
          live: tournament.status === "in_progress" && round.status === "active" && match.status === "pending",
          finished: Boolean(match.winnerName),
          canScore: tournament.canManage,
          canEdit: tournament.canManage && canEditResult(tournament, round, match),
          match
        };
      }
    }
    return null;
  }

  async function refresh() {
    const id = ++request;
    const loaded = current.gameId
      ? await loadGame(current.gameId)
      : await loadTournamentMatch(current.tournamentId, current.matchId);
    if (id !== request || !current) return; // A newer refresh or score change won.
    if (!loaded) {
      dialog.close();
      notify("That match is no longer available.");
      return;
    }
    view = loaded;
    render();
  }

  async function change(body) {
    if (busy) return;
    busy = true;
    request++; // Ignore refreshes that started before this change.
    try {
      const score = await post(`${baseUrl()}/score`, body);
      Object.assign(view.match, score);
      render();
    } catch (error) {
      onError(error);
      await refresh().catch(onError);
    } finally {
      busy = false;
    }
  }

  dialog.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-delta]");
    if (button) change({ side: button.dataset.side, delta: Number(button.dataset.delta) });
  });
  $("matchServe").addEventListener("click", () => change({ serving: 1 - view.match.serving }));
  $("matchReset").addEventListener("click", () => {
    if (confirm("Reset this match to 0 – 0?")) change({ reset: true });
  });
  $("matchEdit").addEventListener("click", async () => {
    try {
      await post(`${baseUrl()}/reopen`);
      await refresh();
    } catch (error) { onError(error); }
  });
  $("matchFinish").addEventListener("click", async () => {
    const { match } = view;
    const winner = match.scoreA > match.scoreB ? match.teamA : match.teamB;
    try {
      if (current.gameId) await post(`${baseUrl()}/finish`);
      else await post(`${baseUrl()}/winner`, { winnerTeamId: winner.id });
      await refresh();
    } catch (error) { onError(error); }
  });
  $("matchForfeit").addEventListener("change", async () => {
    const side = $("matchForfeit").value;
    $("matchForfeit").value = "";
    if (!side) return;
    const winner = view.match[side === "a" ? "teamA" : "teamB"];
    if (!confirm(`Give ${winner.name} the win by walkover? This ends the match.`)) return;
    try {
      if (current.gameId) await post(`${baseUrl()}/finish`, { forfeitWinner: side });
      else await post(`${baseUrl()}/winner`, { winnerTeamId: winner.id, forfeit: true });
      await refresh();
    } catch (error) { onError(error); }
  });
  $("saveToProfile").addEventListener("click", async () => {
    try {
      await post(`${baseUrl()}/save`);
      await refresh();
    } catch (error) { onError(error); }
  });
  $("deleteGame").addEventListener("click", async () => {
    if (!confirm("Delete this game and its score?")) return;
    try {
      await requestApi(baseUrl(), { method: "DELETE" });
      dialog.close();
    } catch (error) { onError(error); }
  });
  $("closeMatch").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    clearInterval(timer);
    const closed = current;
    current = null;
    request++;
    Promise.resolve(onClose(closed.tournamentId)).catch(onError);
  });

  return async function open(target) {
    current = target;
    for (const id of ["matchTitle", "matchState", "matchHint", "matchTeamA", "matchTeamB", "matchPlayersA", "matchPlayersB"]) $(id).textContent = "";
    $("scoreControls").hidden = true;
    dialog.showModal();
    clearInterval(timer);
    // Spectators see new points within a few seconds.
    timer = setInterval(() => {
      if (!busy && document.visibilityState === "visible") refresh().catch(() => {});
    }, 3000);
    try { await refresh(); } catch (error) { dialog.close(); onError(error); }
  };
}
