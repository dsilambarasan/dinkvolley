(async () => {
  const $ = (id) => document.getElementById(id);
  const query = new URLSearchParams(location.search);
  const invite = query.get("invite") ?? "";
  const form = $("authForm");
  const mode = form.dataset.mode;

  const showError = (message) => {
    $("error").textContent = message;
    $("error").hidden = false;
  };

  async function post(url, body) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The request failed.");
    location.assign("/");
  }

  const eye = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="M4 4l16 16"/></svg>';
  for (const input of form.querySelectorAll('input[type="password"]')) {
    const field = document.createElement("div");
    field.className = "password-field";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "eye";
    toggle.innerHTML = eye;
    toggle.setAttribute("aria-label", "Show password");
    toggle.setAttribute("aria-pressed", "false");
    input.replaceWith(field);
    field.append(input, toggle);
    toggle.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      toggle.setAttribute("aria-pressed", String(show));
    });
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    $("error").hidden = true;
    try {
      await post(`/api/auth/${mode}`, { ...Object.fromEntries(new FormData(form)), invite });
    } catch (error) {
      showError(error.message);
      button.disabled = false;
    }
  });

  if (query.get("error") === "suspended") showError("This account is suspended. Ask a club admin for help.");
  if (query.get("error") === "google") showError("Google sign-in did not work. Try again or use email.");
  if (invite) {
    const suffix = `?invite=${encodeURIComponent(invite)}`;
    $("switchLink").href += suffix;
    $("googleLink").href += suffix;
  }

  try {
    const config = await (await fetch(`/api/auth/config?invite=${encodeURIComponent(invite)}`)).json();
    $("googleBlock").hidden = !config.google;
    if (!invite) return;
    if (!config.inviteClubName) {
      showError("This invite link has expired or was turned off. Ask for a new one.");
      $("signIn").hidden = true;
      return;
    }
    $("heading").textContent = `Join ${config.inviteClubName}`;
    $("intro").textContent = "You've been invited to play.";
    if ($("clubField")) $("clubField").hidden = true;
    if (config.signedInAs) {
      $("intro").textContent = `You're logged in as ${config.signedInAs}.`;
      $("signIn").hidden = true;
      $("acceptInvite").textContent = `Join ${config.inviteClubName}`;
      $("acceptInvite").hidden = false;
      $("acceptInvite").addEventListener("click", () => post("/api/invites/accept", { invite }).catch((error) => showError(error.message)));
    }
  } catch {
    showError("Cannot reach the DinkVolley server.");
  }
})();
