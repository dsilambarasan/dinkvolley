// Forgot-password and reset-password pages.
(() => {
  const $ = (id) => document.getElementById(id);
  const showError = (message) => { $("error").textContent = message; $("error").hidden = false; };

  async function post(url, body) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "The request failed.");
    return result;
  }

  const eye = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/><path class="slash" d="M4 4l16 16"/></svg>';
  for (const input of document.querySelectorAll('input[type="password"]')) {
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

  const forgot = $("forgotForm");
  if (forgot) {
    forgot.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = forgot.querySelector('button[type="submit"]');
      button.disabled = true;
      $("error").hidden = true;
      try {
        await post("/api/auth/forgot", { email: new FormData(forgot).get("email") });
        forgot.hidden = true;
        $("intro").hidden = true;
        $("done").textContent = "If an account uses that email, a reset link is on its way. It can take a few minutes, so check your spam folder too. The link works for 1 hour.";
        $("done").hidden = false;
      } catch (error) {
        showError(error.message);
        button.disabled = false;
      }
    });
  }

  const reset = $("resetForm");
  if (reset) {
    // The token follows the # so it is never sent to the server or to other sites.
    const token = location.hash.slice(1);
    history.replaceState(null, "", location.pathname);
    if (!token) {
      reset.hidden = true;
      showError("This link is not complete. Open the link from your email again, or ask for a new one.");
    }
    reset.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(reset);
      $("error").hidden = true;
      if (data.get("password") !== data.get("again")) {
        showError("The two passwords do not match.");
        return;
      }
      const button = reset.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await post("/api/auth/reset", { token, password: data.get("password") });
        reset.hidden = true;
        $("intro").hidden = true;
        $("done").innerHTML = "Your password has been changed and you were signed out everywhere. <a href=\"/login\">Log in</a>";
        $("done").hidden = false;
      } catch (error) {
        showError(error.message);
        button.disabled = false;
      }
    });
  }
})();
