// Message board: posts, replies and deleting. Used for the club board and for a tournament's discussion.
// prefix names the page's elements (prefixList, prefixForm, prefixText, prefixMore), container is the
// section or <details> that holds them, and tournamentId() says which tournament it belongs to, if any.
function createBoard({ requestApi, onError, notify, prefix = "board", container = "board", tournamentId = () => null }) {
  const $ = (id) => document.getElementById(id);
  const query = (extra = "") => {
    const id = tournamentId();
    const parts = [id ? `tournamentId=${id}` : "", extra].filter(Boolean);
    return parts.length ? `?${parts.join("&")}` : "";
  };
  let posts = [];
  let hasMore = false;
  let timer;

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
  function when(value) {
    const date = new Date(value);
    const minutes = Math.round((Date.now() - date) / 60000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }
  function avatar(entry) {
    const node = el("span", "avatar");
    const initials = entry.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
    node.textContent = initials;
    if (entry.avatar !== null) {
      const photo = el("img");
      photo.alt = "";
      photo.src = `/api/profile/avatar/${entry.userId}?v=${entry.avatar}`;
      // Someone who left the club can no longer share their photo; their initials stay.
      photo.addEventListener("error", () => node.replaceChildren(initials));
      node.replaceChildren(photo);
    }
    return node;
  }
  async function send(body, parentId) {
    try {
      await requestApi("/api/board", { method: "POST", body: JSON.stringify({ body, parentId, tournamentId: tournamentId() }) });
      return true;
    } catch (error) {
      onError(error);
      return false;
    }
  }

  function entryNode(entry, isReply) {
    const box = el("article", isReply ? "board-post board-reply" : "board-post");
    const head = el("div", "board-head");
    const who = el("div", "board-who");
    who.append(el("strong", "", entry.name), el("span", "", when(entry.createdAt)));
    head.append(avatar(entry), who);
    box.append(head, el("p", "board-body", entry.body));
    const actions = el("div", "board-actions");
    if (!isReply) actions.append(button("Reply", () => showReply(box, entry)));
    if (entry.canDelete) {
      actions.append(button("Delete", async () => {
        if (!confirm(isReply ? "Delete this reply?" : "Delete this post and its replies?")) return;
        try {
          await requestApi(`/api/board/${entry.id}`, { method: "DELETE" });
          notify("Deleted.");
        } catch (error) { onError(error); }
        await load();
      }, "account-button donate-button"));
    }
    box.append(actions);
    return box;
  }

  function showReply(box, post) {
    if (box.querySelector(".board-reply-form")) return;
    const form = el("form", "board-reply-form");
    const input = el("textarea");
    Object.assign(input, { rows: 2, maxLength: 1000, required: true });
    input.setAttribute("aria-label", `Reply to ${post.name}`);
    const send_ = el("button", "account-button primary", "Post reply");
    send_.type = "submit";
    form.append(input, send_, button("Cancel", () => form.remove()));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      send_.disabled = true;
      if (await send(input.value, post.id)) await load();
      else send_.disabled = false;
    });
    box.append(form);
    input.focus();
  }

  function render() {
    const list = $(`${prefix}List`);
    list.replaceChildren(...posts.map((post) => {
      const node = entryNode(post, false);
      const replies = el("div", "board-replies");
      replies.append(...post.replies.map((reply) => entryNode(reply, true)));
      node.querySelector(".board-actions").before(replies);
      return node;
    }));
    if (!posts.length) list.textContent = tournamentId() ? "No messages yet. Ask a question or share an update about this tournament." : "No posts yet. Start the conversation, for example: who needs a 4th this Saturday?";
    $(`${prefix}More`).hidden = !hasMore;
  }

  async function load() {
    if (container !== "board" && !tournamentId()) return;
    try {
      const data = await requestApi(`/api/board${query()}`);
      posts = data.posts;
      hasMore = data.hasMore;
      render();
    } catch (error) { onError(error); }
  }

  async function loadMore() {
    try {
      const data = await requestApi(`/api/board${query(`before=${posts.at(-1).id}`)}`);
      posts = posts.concat(data.posts);
      hasMore = data.hasMore;
      render();
    } catch (error) { onError(error); }
  }

  $(`${prefix}Form`).addEventListener("submit", async (event) => {
    event.preventDefault();
    const button_ = $(`${prefix}Form`).querySelector('button[type="submit"]');
    button_.disabled = true;
    if (await send($(`${prefix}Text`).value)) {
      $(`${prefix}Text`).value = "";
      await load();
    }
    button_.disabled = false;
  });
  $(`${prefix}More`).addEventListener("click", loadMore);

  // New posts show up on their own, but never while someone is in the middle of typing.
  function start() {
    clearInterval(timer);
    timer = setInterval(() => {
      const box = $(container);
      const shown = box.offsetParent !== null && (box.tagName !== "DETAILS" || box.open);
      const busy = [...box.querySelectorAll("textarea")].some((area) => area.value || area === document.activeElement);
      if (shown && document.visibilityState === "visible" && !busy && posts.length <= PAGE_SIZE) load();
    }, 20000);
  }
  const PAGE_SIZE = 20;
  start();

  return { load, clear() { posts = []; hasMore = false; $(`${prefix}List`).replaceChildren(); $(`${prefix}More`).hidden = true; } };
}
