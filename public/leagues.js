// League formats: names, help text and the extra panels (group tables, ladder, skills draw sessions).
const formatLabels = {
  single_elimination: "Single elimination",
  reseeded_knockout: "Re-seeded knockout (points difference)",
  round_robin: "Round robin",
  round_robin_groups: "Skill-grouped round robin",
  mixed_doubles: "Mixed doubles round robin",
  team_league: "Team league",
  ladder: "Ladder league",
  skills_draw: "Skills draw"
};

const formatHelp = {
  single_elimination: "A knockout bracket drawn once from the seed order. Lose and you are out.",
  reseeded_knockout: "A knockout where every round is drawn again. The first round follows seed order; after that the teams still in are ranked by points difference over all their games, and the best plays the worst (1 v 8, 2 v 7, 3 v 6, 4 v 5). Enter scores on the scoreboard so margins count.",
  round_robin: "Every team plays every other team. The most wins tops the table. Optional playoffs for the best teams.",
  round_robin_groups: "Teams are split into skill groups (by average DUPR, otherwise by seed order). Each group plays its own round robin, then the best teams can meet in playoffs.",
  mixed_doubles: "Men and women rotate partners every round, so everyone partners everyone once. Add each player with their gender; you need equal numbers. Ranked per person.",
  team_league: "Teams of 4 to 8 players meet on scheduled match nights. Each fixture is several games; a fixture win is 2 points, a tie 1. The top teams can go to playoffs.",
  ladder: "A ranked list with no fixed schedule. Challenge someone a few places above you: win and take their place, lose and drop one. Organizers end the season.",
  skills_draw: "No teams or fixed season. Before each session, the players who turned up are grouped by DUPR rating into brackets of four, and each bracket plays three games with changing partners."
};

// Which settings each format uses.
const formatSettings = {
  round_robin: ["playoffSize"],
  round_robin_groups: ["groups", "playoffSize"],
  team_league: ["gamesPerFixture", "playoffSize"],
  ladder: ["challengeRange"]
};

const playoffText = { 2: "a final", 4: "semi-finals and a final", 8: "quarter-finals, semi-finals and a final" };

function readFormatSettings(format, read) {
  const settings = {};
  for (const key of formatSettings[format] ?? []) settings[key] = Number(read(key));
  return settings;
}

function describeSettings(tournament) {
  const s = tournament.settings ?? {};
  const parts = [];
  if (s.groups) parts.push(`${s.groups} groups`);
  if (s.gamesPerFixture) parts.push(`${s.gamesPerFixture} games per fixture`);
  if (s.challengeRange) parts.push(`challenge up to ${s.challengeRange} places above`);
  if ("playoffSize" in s) parts.push(s.playoffSize ? `top ${s.playoffSize} reach the playoffs` : "no playoffs");
  return parts.join(" · ");
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function table(title, headers, rows) {
  const wrap = el("div", "league-table");
  if (title) wrap.append(el("h5", "", title));
  const grid = document.createElement("table");
  const head = grid.createTHead().insertRow();
  for (const header of headers) head.append(Object.assign(document.createElement("th"), { textContent: header }));
  const body = grid.createTBody();
  for (const cells of rows) {
    const row = body.insertRow();
    cells.forEach((cell, index) => {
      const td = row.insertCell();
      td.textContent = cell;
      if (index === 0) td.className = "league-rank";
    });
  }
  wrap.append(grid);
  return wrap;
}

const signed = (value) => (value > 0 ? `+${value}` : String(value));

// Draws the format-specific panel. ctx = { canManage, post, send, refresh, notify, onError }
function renderLeaguePanel(container, tournament, ctx) {
  container.replaceChildren();
  const { format } = tournament;
  const base = `/api/tournaments/${tournament.id}`;
  const started = tournament.status !== "draft" && tournament.status !== "ready";
  const live = tournament.status === "in_progress";
  const run = async (promise, message) => {
    try {
      await promise;
      await ctx.refresh();
      if (message) ctx.notify(message);
    } catch (error) { ctx.onError(error); }
  };

  if (format === "round_robin_groups" && tournament.standings?.length) {
    const groups = [...new Set(tournament.standings.map((row) => row.group))];
    for (const group of groups) {
      const rows = tournament.standings.filter((row) => row.group === group);
      container.append(table(`Group ${String.fromCharCode(64 + group)}`, ["#", "Team", "P", "W", "L", "+/-"],
        rows.map((row, index) => [index + 1, row.name, row.played, row.wins, row.losses, signed(row.diff)])));
    }
  }

  if (format === "team_league" && tournament.standings?.length) {
    container.append(table("League table (fixture win 2, tie 1)", ["#", "Team", "Pts", "Games W-L", "+/-"],
      tournament.standings.map((row, index) => [index + 1, row.name, row.points, `${row.wins}-${row.losses}`, signed(row.diff)])));
  }

  if (tournament.playerStandings?.length) {
    container.append(table("Player standings", ["#", "Player", "P", "W", "L", "+/-"],
      tournament.playerStandings.map((row, index) => [index + 1, row.name, row.played, row.wins, row.losses, signed(row.diff)])));
  }

  if (format === "ladder" && tournament.ladder?.length) {
    container.append(table("Ladder", ["Rank", "Player / team"], tournament.ladder.map((row) => [row.position, row.name])));
    if (live && ctx.canManage) {
      const range = tournament.settings.challengeRange ?? 3;
      const form = el("form", "add-player ladder-challenge");
      const challenger = Object.assign(document.createElement("select"), { ariaLabel: "Challenger", required: true });
      const challenged = Object.assign(document.createElement("select"), { ariaLabel: "Challenged", required: true });
      for (const row of tournament.ladder) challenger.add(new Option(`#${row.position} ${row.name}`, row.id));
      const fill = () => {
        const mine = tournament.ladder.find((row) => row.id === challenger.value);
        challenged.replaceChildren();
        for (const row of tournament.ladder) {
          if (mine && row.position < mine.position && mine.position - row.position <= range) challenged.add(new Option(`#${row.position} ${row.name}`, row.id));
        }
        if (!challenged.options.length) challenged.add(new Option("No one to challenge", ""));
      };
      challenger.addEventListener("change", fill);
      challenger.selectedIndex = Math.min(1, challenger.options.length - 1);
      fill();
      const button = el("button", "", "Record challenge");
      button.type = "submit";
      form.append(challenger, el("span", "", "challenges"), challenged, button);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        run(ctx.post(`${base}/ladder/challenges`, { challengerId: challenger.value, challengedId: challenged.value }), "Challenge set. Score it from the match card.");
      });
      container.append(form);
    }
  }

  if (format === "skills_draw" && live && ctx.canManage) {
    const box = el("div", "session-draw");
    box.append(el("h5", "", "Tonight's session"));
    box.append(el("p", "tournament-empty", "Tick who turned up. Players are grouped by DUPR rating (set it in the Players list) into brackets of four, each playing three games with changing partners."));
    const list = el("div", "attendee-list");
    for (const team of tournament.teams) {
      const label = el("label", "attendee");
      const box1 = Object.assign(document.createElement("input"), { type: "checkbox", checked: true, value: team.id });
      const rating = tournament.roster.find((player) => player.name.toLowerCase() === team.name.toLowerCase())?.dupr;
      label.append(box1, ` ${team.name}${rating ? ` (${rating})` : ""}`);
      list.append(label);
    }
    const draw = el("button", "start-tournament-button", "Draw session");
    draw.type = "button";
    draw.addEventListener("click", () => {
      const attendees = [...list.querySelectorAll("input:checked")].map((input) => input.value);
      run(ctx.post(`${base}/sessions`, { attendees }).then((result) => {
        if (result.sittingOut?.length) ctx.notify(`${result.sittingOut.join(", ")} sits this session out.`);
      }), "Session drawn.");
    });
    box.append(list, draw);
    container.append(box);
  }

  if (live && ctx.canManage && ["ladder", "skills_draw"].includes(format)) {
    const end = el("button", "edit-teams-button", format === "ladder" ? "End the season" : "End the series");
    end.type = "button";
    end.addEventListener("click", () => {
      if (confirm("End it now? Results stay visible but nothing more can be scored.")) run(ctx.post(`${base}/complete`), "Finished.");
    });
    container.append(end);
  }

  container.hidden = !container.childElementCount || !(started || format === "ladder");
}


// Options a tournament was created with, editable until it starts.
const settingFields = {
  groups: ["Skill groups", "number", 2, 8],
  gamesPerFixture: ["Games per fixture", "number", 1, 5],
  challengeRange: ["Challenge range (places above)", "number", 1, 5],
  playoffSize: ["Playoffs", "select"]
};

function renderSettingsForm(form, tournament, canManage, save) {
  const keys = formatSettings[tournament.format] ?? [];
  const editable = canManage && keys.length && ["draft", "ready"].includes(tournament.status);
  form.hidden = !editable;
  if (!editable) return;
  const typing = form.contains(document.activeElement) && document.activeElement.matches("input, select");
  if (typing && form.dataset.tournament === tournament.id) return;
  form.dataset.tournament = tournament.id;
  form.replaceChildren();
  for (const key of keys) {
    const [text, kind, min, max] = settingFields[key];
    const label = el("label", "", text);
    let input;
    if (kind === "select") {
      input = document.createElement("select");
      for (const [value, name] of [[0, "No playoffs"], [2, "Top 2 (final)"], [4, "Top 4 (semi-finals)"], [8, "Top 8 (quarter-finals)"]]) input.add(new Option(name, value));
    } else {
      input = Object.assign(document.createElement("input"), { type: "number", min, max });
    }
    input.dataset.key = key;
    input.value = tournament.settings?.[key] ?? "";
    label.append(input);
    form.append(label);
  }
  const button = el("button", "", tournament.status === "ready" ? "Save options (rebuilds draw)" : "Save options");
  button.type = "submit";
  form.append(button);
  form.onsubmit = (event) => {
    event.preventDefault();
    const settings = {};
    for (const input of form.querySelectorAll("[data-key]")) settings[input.dataset.key] = Number(input.value);
    save(settings);
  };
}


// Team league: pick up to two players per side for one game.
function lineupEditor(tournament, match, save) {
  const box = document.createElement("details");
  box.className = "lineup-editor";
  const hasLineup = match.teamA.lineup || match.teamB.lineup;
  box.append(el("summary", "", hasLineup ? "Change players" : "Choose players"));
  const picks = [];
  for (const [side, team] of [["A", match.teamA], ["B", match.teamB]]) {
    const group = el("fieldset", "lineup-side");
    group.append(el("legend", "", `${team.name} (up to 2)`));
    const inputs = team.players.map((name) => {
      const label = el("label", "attendee");
      const input = Object.assign(document.createElement("input"), { type: "checkbox", value: name, checked: (team.lineup ?? []).includes(name) });
      input.addEventListener("change", () => {
        if (group.querySelectorAll("input:checked").length > 2) input.checked = false;
      });
      label.append(input, ` ${name}`);
      group.append(label);
      return input;
    });
    picks.push(inputs);
    box.append(group);
  }
  const button = el("button", "score-button", "Save players");
  button.type = "button";
  button.addEventListener("click", () => save(
    picks[0].filter((input) => input.checked).map((input) => input.value),
    picks[1].filter((input) => input.checked).map((input) => input.value)
  ));
  box.append(button);
  return box;
}
