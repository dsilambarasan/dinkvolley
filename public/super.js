// Super admin screen: every account with its clubs, plus clubs and tournaments.
function createSuperAdmin({ requestApi, onError, notify, onChange }) {
  const $ = (id) => document.getElementById(id);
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
  function input(value, label, type = "text") {
    const node = el("input");
    Object.assign(node, { type, value });
    node.placeholder = label;
    node.setAttribute("aria-label", label);
    return node;
  }
  async function act(method, url, body, message) {
    try {
      await requestApi(`/api/super${url}`, { method, body: body && JSON.stringify(body) });
      if (message) notify(message);
      await onChange();
    } catch (error) { onError(error); }
    await load();
  }

  function userCard(user) {
    const card = el("div", "super-card");
    const form = el("form", "super-form");
    const name = input(user.name, "Name");
    const email = input(user.email, "Email", "email");
    const password = input("", "New password (optional)", "password");
    password.autocomplete = "new-password";
    const save = el("button", "account-button", "Save");
    form.append(name, email, password, save);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      act("PUT", `/users/${user.id}`, { name: name.value, email: email.value, password: password.value }, "Account saved.");
    });
    const head = el("div", "super-head");
    const initials = user.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
    const avatar = el("span", "avatar");
    if (user.avatar === null) {
      avatar.textContent = initials;
    } else {
      const photo = el("img");
      photo.alt = "";
      photo.src = `/api/profile/avatar/${user.id}?v=${user.avatar}`;
      avatar.append(photo);
    }
    head.append(avatar, el("strong", "", `${user.name}${user.isSuper ? " · Super admin" : ""}`));
    if (user.suspended) head.append(el("span", "suspended-tag", "Suspended"));
    card.append(head, form);
    if (user.avatar !== null) {
      card.append(button("Remove photo", () => {
        if (confirm(`Remove ${user.name}'s profile photo?`)) act("DELETE", `/users/${user.id}/avatar`, undefined, "Photo removed.");
      }));
    }
    // Super admins are not suspended directly, so there is always someone who can undo it.
    if (!user.isSuper || user.suspended) {
      card.append(button(user.suspended ? "Reactivate account" : "Suspend account", () => {
        const warning = user.suspended
          ? `Let ${user.name} sign in again?`
          : `Suspend ${user.name}? They are signed out now and cannot sign in. Their clubs, games and results stay.`;
        if (confirm(warning)) act("PUT", `/users/${user.id}/suspend`, { suspended: !user.suspended }, user.suspended ? "Account reactivated." : "Account suspended.");
      }, user.suspended ? "account-button primary" : "account-button donate-button"));
    }
    const make = !user.isSuper;
    card.append(button(make ? "Make super admin" : "Remove super admin", () => {
      const warning = make
        ? `Make ${user.name} a super admin? They will be able to edit anything in the portal.`
        : `Remove super admin from ${user.name}?`;
      if (confirm(warning)) act("PUT", `/users/${user.id}/super`, { isSuper: make }, make ? `${user.name} is now a super admin.` : "Super admin removed.");
    }, make ? "account-button" : "account-button donate-button"));
    card.append(el("span", "", user.clubs.length ? "Clubs:" : "Not in any club."));
    for (const club of user.clubs) {
      const row = el("div", "roster-row");
      row.append(el("strong", "", club.name), el("span", "", club.role === "admin" ? "Admin" : "Member"));
      const url = `/clubs/${club.clubId}/members/${user.id}`;
      row.append(
        button(club.role === "admin" ? "Make member" : "Make admin", () => act("PUT", url, { role: club.role === "admin" ? "member" : "admin" })),
        button("Remove", () => {
          if (confirm(`Remove ${user.name} from ${club.name}?`)) act("DELETE", url);
        }, "remove"));
      card.append(row);
    }
    const others = data.clubs.filter((club) => !user.clubs.some((own) => own.clubId === club.id));
    if (others.length) {
      const select = el("select");
      select.setAttribute("aria-label", `Add ${user.name} to a club`);
      select.append(new Option("Add to a club…", ""), ...others.map((club) => new Option(club.name, club.id)));
      select.addEventListener("change", () => act("PUT", `/clubs/${select.value}/members/${user.id}`, { role: "member" }));
      card.append(select);
    }
    return card;
  }

  // A name field with Save and Delete, used for clubs and tournaments.
  function namedRow(kind, item, detail, warning) {
    const row = el("form", "super-form");
    const name = input(item.name, `${kind} name`);
    row.append(name, el("span", "", detail), el("button", "account-button", "Save"),
      button("Delete", () => {
        if (confirm(warning)) act("DELETE", `/${kind}s/${item.id}`);
      }, "account-button donate-button"));
    row.addEventListener("submit", (event) => {
      event.preventDefault();
      act("PUT", `/${kind}s/${item.id}`, { name: name.value }, "Saved.");
    });
    return row;
  }

  $("createUserForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await requestApi("/api/super/users", { method: "POST", body: JSON.stringify({
        name: $("newUserName").value, email: $("newUserEmail").value, password: $("newUserPassword").value,
        clubId: $("newUserClub").value, role: $("newUserRole").value
      }) });
      $("createUserForm").reset();
      $("createUserPanel").open = false;
      notify("Account created.");
      await onChange();
    } catch (error) { onError(error); }
    await load();
  });

  function render() {
    // Keep the chosen club while the list refreshes.
    const chosenClub = $("newUserClub").value;
    $("newUserClub").replaceChildren(new Option("No club", ""), ...data.clubs.map((club) => new Option(club.name, club.id)));
    $("newUserClub").value = data.clubs.some((club) => club.id === chosenClub) ? chosenClub : "";
    const query = $("superSearch").value.trim().toLowerCase();
    const matches = (...values) => values.some((value) => value.toLowerCase().includes(query));
    const fill = (id, nodes, empty) => {
      $(id).replaceChildren(...nodes);
      if (!nodes.length) $(id).textContent = empty;
    };
    fill("superUsers", data.users.filter((user) => matches(user.name, user.email)).map(userCard), "No account matches.");
    fill("superPlayers", data.players.filter((player) => matches(player.name)).map((player) => {
      const row = el("div", "roster-row");
      row.append(el("strong", "", player.name), el("span", "", player.clubs.join(", ")));
      return row;
    }), "No player matches.");
    fill("superClubs", data.clubs.filter((club) => matches(club.name)).map((club) => namedRow("club", club,
      `${club.members} members`, `Delete ${club.name} with all its tournaments, games and polls? This cannot be undone.`)), "No club matches.");
    fill("superTournaments", data.tournaments.filter((entry) => matches(entry.name, entry.clubName)).map((entry) => namedRow("tournament", entry,
      `${entry.clubName} · ${entry.status.replace("_", " ")}`, `Delete ${entry.name} and its results? This cannot be undone.`)), "No tournament matches.");
  }

  async function load() {
    try {
      data = await requestApi("/api/super/overview");
      render();
    } catch (error) { onError(error); }
  }
  $("superSearch").addEventListener("input", () => { if (data) render(); });

  return { load };
}
