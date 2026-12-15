// "Dec 19 – Dec 20, 2026". Built from parts so the time zone cannot shift the day.
function formatDates(startDate, endDate) {
  if (!startDate) return "";
  const format = (value) => {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  };
  return !endDate || endDate === startDate ? format(startDate) : `${format(startDate)} – ${format(endDate)}`;
}

const categoryLabels = { recreational: "Recreational", competitive: "Competitive" };

// Home screen: your clubs and their tournaments, or public tournaments nearby.
function createHome({ requestApi, post, onError, manage, openMatch, onLoad }) {
  const $ = (id) => document.getElementById(id);
  const open = { clubs: new Set(), tournament: null };
  let data = null;
  let position = null;
  let firstLoad = true;

  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }

  const statusLabel = { in_progress: "Live", draft: "Upcoming", ready: "Upcoming", completed: "Finished" };

  function toggleButton(className, expanded, onClick) {
    const button = el("button", className);
    button.type = "button";
    button.setAttribute("aria-expanded", String(expanded));
    button.addEventListener("click", onClick);
    return button;
  }

  function renderDetail(container, tournament) {
    if (tournament.status === "draft") {
      container.append(el("div", "", `Not started yet. ${tournament.teams.length} teams entered.`));
    }
    if (tournament.status === "ready") container.append(el("div", "", "The draw is set. Play has not started yet."));
    // Active round first, then what is coming, then past results.
    const order = { active: 0, waiting: 1, completed: 2 };
    for (const round of [...tournament.rounds].sort((a, b) => order[a.status] - order[b.status])) {
      container.append(el("h4", "", round.label));
      for (const match of round.matches) {
        if (!match.teamA && !match.teamB && match.status !== "waiting") continue;
        const live = round.status === "active" && match.status === "pending";
        const playable = match.teamA && match.teamB && match.status !== "waiting";
        const row = el(playable ? "button" : "div", live ? "tour-match on-court" : "tour-match");
        if (playable) {
          row.type = "button";
          row.addEventListener("click", () => openMatch({ tournamentId: tournament.id, matchId: match.id }));
        }
        const score = `${match.scoreA} – ${match.scoreB}`;
        const scored = match.scoreA > 0 || match.scoreB > 0;
        const fallback = match.status === "waiting" ? "TBD" : "BYE";
        row.append(el("span", "", `${match.teamA?.name ?? fallback} vs ${match.teamB?.name ?? fallback}`));
        row.append(el("span", "", live ? `● Live ${score}` : match.winnerName ? `${match.winnerName} won${match.forfeit ? " by walkover" : scored ? ` ${score}` : ""}` : ""));
        container.append(row);
      }
    }
    if (tournament.isMember) {
      const button = el("button", "account-button", tournament.canManage ? "Manage tournament" : "View tournament");
      button.type = "button";
      button.addEventListener("click", () => manage(tournament).catch(onError));
      container.append(button);
    }
  }

  function tournamentItem(summary, extra) {
    const item = el("div", "tour");
    const expanded = open.tournament === summary.id;
    const button = toggleButton("tour-toggle", expanded, () => {
      open.tournament = expanded ? null : summary.id;
      render().catch(onError);
    });
    const title = el("span", "", summary.name);
    title.append(el("small", "", [categoryLabels[summary.category], formatDates(summary.startDate, summary.endDate), extra, summary.venue, `${summary.teamCount} teams`].filter(Boolean).join(" · ")));
    const live = summary.status === "in_progress";
    button.append(title, el("span", live ? "live-pill" : "live-pill quiet", statusLabel[summary.status]));
    item.append(button);
    return item;
  }

  function gameRow(game) {
    const row = el("button", game.finished ? "tour-match" : "tour-match on-court");
    row.type = "button";
    row.addEventListener("click", () => openMatch({ gameId: game.id }));
    row.append(el("span", "", `${game.teamA.join(" & ")} vs ${game.teamB.join(" & ")}`));
    row.append(el("span", "", game.forfeit ? "Walkover" : `${game.finished ? "Final" : "● Live"} ${game.scoreA} – ${game.scoreB}`));
    return row;
  }

  let gameClubId = null;
  function startGame(club) {
    gameClubId = club.id;
    $("gameForm").reset();
    $("knownPlayers").replaceChildren(...club.playerNames.map((name) => new Option(name)));
    $("a1").value = $("userName").textContent.slice(0, 50);
    $("gameDialog").showModal();
    $("a2").focus();
  }
  $("cancelGame").addEventListener("click", () => $("gameDialog").close());
  $("gameForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const side = (...ids) => ids.map((id) => $(id).value.trim()).filter(Boolean);
    try {
      const game = await post("/api/casual", { clubId: gameClubId, teamA: side("a1", "a2"), teamB: side("b1", "b2") });
      $("gameDialog").close();
      await load();
      openMatch({ gameId: game.id });
    } catch (error) { onError(error); }
  });

  async function render() {
    const list = document.createDocumentFragment();
    const nearby = document.createDocumentFragment();
    const inClub = data.clubs.length > 0;
    let detailHost = null;
    const add = (target, summary, extra) => {
      const item = tournamentItem(summary, extra);
      if (open.tournament === summary.id) detailHost = item;
      target.append(item);
    };

    for (const club of data.clubs) {
      const card = el("div", "card");
      const expanded = open.clubs.has(club.id);
      const button = toggleButton("club-toggle", expanded, () => {
        if (expanded) open.clubs.delete(club.id);
        else open.clubs.add(club.id);
        render().catch(onError);
      });
      button.append(el("span", "", `${expanded ? "▾" : "▸"} ${club.name}`));
      if (club.liveTournaments || club.liveMatches) {
        button.append(el("span", "live-pill", club.liveMatches
          ? `● ${club.liveMatches} live ${club.liveMatches === 1 ? "match" : "matches"}`
          : "● Live"));
      }
      card.append(button);
      if (expanded) {
        const body = el("div", "club-body");
        const newGame = el("button", "account-button primary", "+ New game");
        newGame.type = "button";
        newGame.addEventListener("click", () => startGame(club));
        body.append(newGame);
        if (club.games.length) body.append(el("h3", "home-heading", "Regular games"));
        for (const game of club.games) body.append(gameRow(game));
        body.append(el("h3", "home-heading", "Tournaments"));
        for (const tournament of club.tournaments) add(body, tournament);
        if (!club.tournaments.length) body.append(el("p", "tournament-empty", "No tournaments yet."));
        card.append(body);
      }
      list.append(card);
    }
    for (const tournament of data.nearby ?? []) {
      add(nearby, tournament, `${tournament.clubName} · ${tournament.distanceMiles.toFixed(1)} mi`);
    }

    // Fetch before touching the page so a refresh does not flicker.
    if (detailHost) {
      const detail = el("div", "tour-detail");
      renderDetail(detail, await requestApi(`/api/home/tournaments/${open.tournament}`));
      detailHost.append(detail);
    }
    $("homeList").replaceChildren(list);
    $("nearbyList").replaceChildren(nearby);
    $("noClub").hidden = inClub;
    $("findNearby").hidden = Boolean(position);
    $("homeMessage").textContent = !inClub && data.nearby?.length === 0
      ? `No public tournaments within ${data.radiusMiles} miles right now.`
      : "";
  }

  async function load() {
    try {
      const result = await requestApi("/api/home");
      if (!result.clubs.length && position) {
        const nearby = await requestApi(`/api/home/nearby?lat=${position.latitude}&lng=${position.longitude}`);
        result.nearby = nearby.tournaments;
        result.radiusMiles = nearby.radiusMiles;
      }
      data = result;
      onLoad(result.clubs);
      // Open the only club, or the top one if it has something live.
      if (firstLoad && data.clubs.length && (data.clubs.length === 1 || data.clubs[0].liveTournaments)) {
        open.clubs.add(data.clubs[0].id);
      }
      firstLoad = false;
      await render();
    } catch (error) {
      $("homeMessage").textContent = error.message;
    }
  }

  $("findNearby").addEventListener("click", () => {
    $("homeMessage").textContent = "Finding tournaments…";
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => { position = coords; load(); },
      () => { $("homeMessage").textContent = "Location is blocked. Allow it in your browser to see nearby tournaments."; }
    );
  });

  // Keep live results current while Home is on screen.
  setInterval(() => {
    if (!$("home").hidden && document.visibilityState === "visible") load();
  }, 15000);

  return { load };
}
