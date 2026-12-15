// King of the Court screen: advanced players, availability polls, courts and rounds.
function createLadder({ requestApi, onError, notify }) {
  const $ = (id) => document.getElementById(id);
  const drafts = new Map(); // pollId -> { size, courts: [[name, ...]] } while the admin is filling courts
  const opened = new Set(); // completed sessions the user has expanded
  const voteTabs = new Map(); // pollId -> which vote list is showing
  let data = null;

  function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  function button(label, onClick, className = "account-button") {
    const node = el("button", className, label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }
  const send = (method, url, body) => requestApi(`/api/ladder${url}`, { method, body: body && JSON.stringify(body) });
  async function act(method, url, body) {
    try {
      await send(method, url, body);
    } catch (error) { onError(error); }
    await load();
  }
  const day = (value) => {
    const [year, month, date] = value.split("-").map(Number);
    return new Date(year, month - 1, date).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  };

  function renderAdvanced() {
    const advanced = data.members.filter((member) => member.advanced);
    $("advancedList").replaceChildren(...advanced.map((member) => {
      const row = el("div", "roster-row");
      row.append(el("strong", "", member.name));
      if (data.isAdmin) row.append(button("Remove", () => act("PUT", `/advanced/${member.id}`, { advanced: false }), "remove"));
      return row;
    }));
    if (!advanced.length) $("advancedList").textContent = "No advanced players yet.";
    const others = data.members.filter((member) => !member.advanced);
    $("advancedForm").hidden = !data.isAdmin || !others.length;
    $("advancedSelect").replaceChildren(new Option("Choose a member…", ""), ...others.map((member) => new Option(member.name, member.id)));
  }

  // Priority players, then everyone else who voted in, go onto new courts by themselves.
  // The last court may be part-filled; the admin completes or changes it.
  function autoCourts(poll, size) {
    const priority = data.priority.map((entry) => entry.name);
    const queue = [...new Set([...priority, ...poll.playing])];
    const courts = [];
    while (queue.length) courts.push(Array.from({ length: size * 2 }, () => queue.shift() ?? ""));
    return courts;
  }

  function courtPicker(poll) {
    const box = el("div", "court-picker");
    const draft = drafts.get(poll.id) ?? { size: 2, courts: [], touched: false };
    drafts.set(poll.id, draft);
    // Until the admin changes something, the courts follow the votes and the priority list.
    if (!draft.touched) draft.courts = autoCourts(poll, draft.size);
    const priorityNames = data.priority.map((entry) => entry.name);
    const others = [...new Set([...data.members.map((member) => member.name), ...data.playerNames])]
      .filter((name) => !poll.playing.includes(name) && !priorityNames.includes(name));

    const format = el("select");
    format.setAttribute("aria-label", "Court format");
    format.append(new Option("Doubles (4 per court)", "2"), new Option("Singles (2 per court)", "1"));
    format.value = String(draft.size);
    format.addEventListener("change", () => {
      draft.size = Number(format.value);
      draft.touched = false;
      render();
    });
    box.append(el("h4", "", "Assign courts"), el("p", "", "Court 1 is the top court."), format);
    if (priorityNames.length) {
      const absent = priorityNames.filter((name) => !poll.playing.includes(name));
      box.append(el("p", "", `Priority players from ${data.priority[0].title} are placed first.${absent.length ? ` Placed but did not vote: ${absent.join(", ")}.` : ""}`));
    }

    const selects = []; // [select, places, index]
    const waiting = el("p");
    // Each dropdown offers only players who are not on a court, plus the one it already holds.
    const fillSelects = () => {
      const used = new Set(draft.courts.flat().filter(Boolean));
      for (const [select, places, index] of selects) {
        const value = places[index];
        const groups = [["Priority", priorityNames], ["Voted in", poll.playing.filter((name) => !priorityNames.includes(name))], ["Others", others]]
          .map(([label, names]) => {
            const group = document.createElement("optgroup");
            group.label = label;
            group.append(...names.filter((name) => name === value || !used.has(name)).map((name) => new Option(name, name)));
            return group;
          });
        select.replaceChildren(new Option(`Player ${index + 1}…`, ""), ...groups.filter((group) => group.children.length));
        select.value = value;
      }
      const left = poll.playing.filter((name) => !used.has(name));
      waiting.textContent = left.length ? `Not on a court yet (${left.length}): ${left.join(", ")}` : "Everyone who voted in is on a court.";
    };

    draft.courts.forEach((places, courtIndex) => {
      const court = el("fieldset");
      court.append(el("legend", "", `Court ${courtIndex + 1}`));
      places.forEach((value, place) => {
        const select = el("select");
        select.setAttribute("aria-label", `Court ${courtIndex + 1} player ${place + 1}`);
        select.addEventListener("change", () => {
          places[place] = select.value;
          draft.touched = true;
          fillSelects();
        });
        selects.push([select, places, place]);
        court.append(select);
      });
      court.append(button("Remove court", () => { draft.courts.splice(courtIndex, 1); draft.touched = true; render(); }, "account-button donate-button"));
      box.append(court);
    });
    fillSelects();
    box.append(waiting);

    const actions = el("div", "dialog-actions");
    actions.append(button("+ Add court", () => {
      draft.courts.push(Array(draft.size * 2).fill(""));
      draft.touched = true;
      render();
    }));
    if (draft.courts.length) {
      actions.append(button("Assign courts", () => act("POST", `/polls/${poll.id}/courts`, {
        courts: draft.courts.map((places) => ({ players: places }))
      }), "account-button primary"));
    }
    box.append(actions);
    return box;
  }

  // The three ways to split four players into two pairs.
  function partnerPicker(poll, game, players) {
    const [a, b, c, d] = players;
    const select = el("select", "partners");
    select.setAttribute("aria-label", `Court ${game.court} partners`);
    select.append(new Option(game.teamB.length ? "Change partners…" : "Choose partners…", ""),
      ...[[[a, b], [c, d]], [[a, c], [b, d]], [[a, d], [b, c]]].map(([one, two]) =>
        new Option(`${one.join(" & ")}  vs  ${two.join(" & ")}`, JSON.stringify(one))));
    select.addEventListener("change", () => {
      if (select.value) act("PUT", `/polls/${poll.id}/games/${game.id}/partners`, { partners: JSON.parse(select.value) });
    });
    return select;
  }

  function courtRow(poll, game, current) {
    const row = el("div", "ladder-court");
    row.append(el("h5", "", `Court ${game.court}`));
    const players = [...game.teamA, ...game.teamB];
    const canPair = current && players.length === 4 && game.scoreA === null &&
      (data.isAdmin || players.some((name) => name.toLowerCase() === data.myName?.toLowerCase()));
    if (!game.teamB.length) {
      row.append(el("p", "", players.join(", ")));
      if (canPair) row.append(partnerPicker(poll, game, players));
      else if (current) row.append(el("p", "", "Waiting for partners."));
      return row;
    }
    const editable = current && data.isAdmin;
    const inputs = [];
    for (const [team, score] of [[game.teamA, game.scoreA], [game.teamB, game.scoreB]]) {
      const line = el("div", "ladder-side");
      const winner = game.scoreA !== null && score === Math.max(game.scoreA, game.scoreB);
      line.append(el("strong", "", `${team.join(" & ")}${winner ? (game.forfeit ? " ✓ (walkover)" : " ✓") : ""}`));
      if (editable) {
        const input = el("input");
        Object.assign(input, { type: "number", min: "0", max: "99", inputMode: "numeric", value: score ?? "" });
        input.setAttribute("aria-label", `Court ${game.court} score for ${team.join(" and ")}`);
        inputs.push(input);
        line.append(input);
      } else {
        line.append(el("span", "", score === null ? "–" : String(score)));
      }
      row.append(line);
    }
    if (editable) {
      row.append(button("Save result", () => {
        if (inputs.some((input) => input.value === "")) {
          notify("Enter both scores.");
          return;
        }
        act("PUT", `/polls/${poll.id}/games/${game.id}`, { scoreA: Number(inputs[0].value), scoreB: Number(inputs[1].value) });
      }));
      const walkover = el("select", "walkover");
      walkover.setAttribute("aria-label", `Court ${game.court} walkover or forfeit`);
      walkover.append(new Option("Walkover / forfeit…", ""),
        new Option(`${game.teamA.join(" & ")} win (other side forfeits)`, "a"),
        new Option(`${game.teamB.join(" & ")} win (other side forfeits)`, "b"));
      walkover.addEventListener("change", () => {
        const side = walkover.value;
        walkover.value = "";
        const winners = (side === "a" ? game.teamA : game.teamB).join(" & ");
        if (side && confirm(`Give ${winners} the win by walkover?`)) act("PUT", `/polls/${poll.id}/games/${game.id}`, { forfeitWinner: side });
      });
      row.append(walkover);
    }
    if (canPair) row.append(partnerPicker(poll, game, players));
    return row;
  }

  // Choosing a name and court saves straight away and puts that player on the priority list.
  function prioritySection(poll) {
    const box = el("div", "priority");
    box.append(el("h4", "", "Priority list"),
      el("p", "", "Choose the court you finished on to get priority at the next King of the Court."));
    const mine = poll.players.find((name) => name.toLowerCase() === data.myName?.toLowerCase());
    const choices = data.isAdmin ? poll.players : mine ? [mine] : [];
    const save = (name, court) => act("PUT", `/polls/${poll.id}/finish`, { name, court });
    const courtOf = (name) => String(poll.finishes.find((entry) => entry.name === name)?.court ?? "");

    if (choices.length) {
      const form = el("div", "finish-row");
      const who = el("select");
      who.setAttribute("aria-label", "Player name");
      if (choices.length > 1) who.append(new Option("Choose name…", ""));
      who.append(...choices.map((name) => new Option(name, name)));
      const where = el("select");
      where.setAttribute("aria-label", "Finishing court");
      where.append(new Option("Choose court…", ""),
        ...Array.from({ length: poll.courtCount }, (_, index) => new Option(`Court ${index + 1}`, String(index + 1))));
      where.value = who.value ? courtOf(who.value) : "";
      who.addEventListener("change", () => { where.value = who.value ? courtOf(who.value) : ""; });
      where.addEventListener("change", () => {
        if (!where.value) return;
        if (!who.value) {
          where.value = "";
          notify("Choose a name first.");
          return;
        }
        save(who.value, Number(where.value));
      });
      form.append(who, where);
      box.append(form);
    }

    if (!poll.finishes.length) box.append(el("p", "", "Nobody yet."));
    poll.finishes.forEach((entry, index) => {
      const row = el("div", "roster-row");
      row.append(el("strong", "", `${index + 1}. ${entry.name}`), el("span", "", `Court ${entry.court}`));
      if (data.isAdmin || entry.name === mine) row.append(button("Remove", () => save(entry.name, null), "remove"));
      box.append(row);
    });
    if (data.isAdmin) box.append(button("Reopen session", () => act("DELETE", `/polls/${poll.id}/complete`)));
    return box;
  }

  // Who is coming and who is not, as two tabs.
  function voteLists(poll) {
    const box = el("div", "vote-lists");
    const tabs = el("div", "vote-tabs");
    tabs.setAttribute("role", "tablist");
    const panel = el("div", "vote-panel");
    panel.setAttribute("role", "tabpanel");
    const lists = [["going", "Going", poll.playing], ["notGoing", "Not going", poll.notPlaying]];
    const show = (key) => {
      voteTabs.set(poll.id, key);
      for (const tab of tabs.children) tab.setAttribute("aria-selected", String(tab.dataset.key === key));
      const names = lists.find((list) => list[0] === key)[2];
      panel.replaceChildren(...names.map((name) => el("span", "vote-name", name)));
      if (!names.length) panel.textContent = "Nobody yet.";
    };
    for (const [key, label, names] of lists) {
      const tab = button(`${label} (${names.length})`, () => show(key), "vote-tab");
      tab.setAttribute("role", "tab");
      tab.dataset.key = key;
      tabs.append(tab);
    }
    show(voteTabs.get(poll.id) ?? "going");
    box.append(tabs, panel);
    return box;
  }

  function pollCard(poll) {
    const card = el(poll.completed ? "details" : "article", "poll");
    const heading = el("h3", "", `${poll.title} · ${day(poll.playDate)}${poll.completed ? " · Completed" : ""}`);
    if (poll.completed) {
      // Finished sessions start collapsed, and stay open across refreshes once expanded.
      const summary = el("summary");
      summary.append(heading);
      card.append(summary);
      card.open = opened.has(poll.id);
      card.addEventListener("toggle", () => { if (card.open) opened.add(poll.id); else opened.delete(poll.id); });
    } else {
      card.append(heading);
    }
    const ends = new Date(poll.closesAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    card.append(el("p", "", `${poll.closed ? "Voting ended" : `Voting ends ${ends}`}${poll.advancedOnly ? " · Advanced players only" : ""}`));

    const actions = el("div", "dialog-actions");
    if (!poll.closed && poll.eligible) {
      for (const [label, playing] of [["I'm in", true], ["I'm out", false]]) {
        const choice = button(label, () => act("POST", `/polls/${poll.id}/vote`, { playing }),
          poll.myVote === playing ? "account-button primary" : "account-button");
        choice.setAttribute("aria-pressed", String(poll.myVote === playing));
        actions.append(choice);
      }
    }
    if (data.isAdmin) {
      if (!poll.closed) actions.append(button("End voting now", () => {
        if (confirm("End voting now?")) act("POST", `/polls/${poll.id}/close`);
      }));
      actions.append(button("Delete", () => {
        if (confirm(`Delete "${poll.title}" and its results?`)) act("DELETE", `/polls/${poll.id}`);
      }, "account-button donate-button"));
    }
    card.append(actions, voteLists(poll));

    if (poll.closed && !poll.rounds.length) {
      card.append(data.isAdmin ? courtPicker(poll) : el("p", "", "Waiting for the admin to assign courts."));
    }
    // Newest round first; only it can be edited.
    for (let index = poll.rounds.length - 1; index >= 0; index--) {
      const current = index === poll.rounds.length - 1;
      card.append(el("h4", "", poll.rounds.length === 1 ? "Courts" : `Round ${index + 1}`));
      for (const game of poll.rounds[index]) card.append(courtRow(poll, game, current && !poll.completed));
      if (current && data.isAdmin && !poll.completed) {
        const controls = el("div", "dialog-actions");
        if (poll.rounds[index].every((game) => game.scoreA !== null)) {
          controls.append(button("Next round: winners up, losers down",
            () => act("POST", `/polls/${poll.id}/next`, { round: index + 1 }), "account-button primary"));
        }
        if (index === 0 && poll.rounds[0].every((game) => game.scoreA === null)) {
          controls.append(button("Redo courts", () => act("DELETE", `/polls/${poll.id}/courts`)));
        }
        controls.append(button("Completed", () => {
          if (confirm("Mark this session completed? Courts and results will be locked.")) act("POST", `/polls/${poll.id}/complete`);
        }, "account-button primary"));
        card.append(controls);
      }
    }
    if (poll.completed) card.append(prioritySection(poll));
    return card;
  }

  function render() {
    renderAdvanced();
    $("pollForm").hidden = !data.isAdmin;
    $("pollList").replaceChildren(...data.polls.map(pollCard));
    if (!data.polls.length) $("pollList").textContent = "No polls yet.";
  }

  async function load() {
    try {
      data = await requestApi("/api/ladder");
      render();
    } catch (error) { onError(error); }
  }

  $("advancedForm").addEventListener("submit", (event) => {
    event.preventDefault();
    act("PUT", `/advanced/${$("advancedSelect").value}`, { advanced: true });
  });
  $("pollForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await send("POST", "/polls", {
        title: $("pollTitle").value,
        playDate: $("pollDate").value,
        closesAt: new Date($("pollCloses").value).toISOString(),
        advancedOnly: $("pollAudience").value === "advanced"
      });
      $("pollForm").reset();
    } catch (error) { onError(error); }
    await load();
  });

  return { load };
}
