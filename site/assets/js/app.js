import { api, ApiError } from "./api.js";

/* ============================ state ============================ */
const state = {
  participants: [],
  meta: { lastSyncedAt: null, syncStatus: "never", total: 0 },
  sort: "rank",
  query: "",
  pendingDelete: null,
  loading: true,
};

const $ = (id) => document.getElementById(id);
const el = {
  authGate: $("authGate"), app: $("app"), loginForm: $("loginForm"), loginBtn: $("loginBtn"),
  loginMsg: $("loginMsg"), loginPassword: $("loginPassword"),
  lbBody: $("lbBody"), empty: $("emptyState"), skeleton: $("skeleton"),
  podiumWrap: $("podiumWrap"), podium: $("podium"),
  syncText: $("syncText"), syncDot: $("syncDot"), footSync: $("footSync"), footCount: $("footCount"),
  search: $("searchInput"), refreshBtn: $("refreshBtn"), logoutBtn: $("logoutBtn"),
  addBtn: $("addBtn"), emptyAddBtn: $("emptyAddBtn"),
  addModal: $("addModal"), addForm: $("addForm"), addUsername: $("addUsername"),
  addError: $("addError"), addSubmit: $("addSubmit"),
  deleteModal: $("deleteModal"), deleteForm: $("deleteForm"), delPassword: $("delPassword"),
  delError: $("delError"), delSubmit: $("delSubmit"), delName: $("delName"),
  toastStack: $("toastStack"), offlineBanner: $("offlineBanner"),
};

/* ============================ utils ============================ */
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ESC[c]);

function timeAgo(iso) {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function fmtScore(v) {
  if (v === null || v === undefined) return "—";
  return Number(v).toLocaleString();
}

function toast(message, kind, ms) {
  const node = document.createElement("div");
  node.className = "toast " + (kind || "info");
  node.textContent = message;
  el.toastStack.appendChild(node);
  setTimeout(function () {
    node.classList.add("out");
    setTimeout(function () { node.remove(); }, 260);
  }, ms || 4200);
}

function setBusy(btn, on) { btn.classList.toggle("loading", !!on); btn.disabled = !!on; }
function openModal(node) {
  node.hidden = false;
  setTimeout(function () { const i = node.querySelector("input"); if (i) i.focus(); }, 60);
}
function closeModal(node) { node.hidden = true; }

/* ============================ auth ============================ */
async function checkSession() {
  try {
    const s = await api.session();
    if (s && s.authenticated) {
      showApp();
      await loadLeaderboard();
      return true;
    }
  } catch (err) {
    console.warn("session check failed", err);
  }
  showAuth();
  return false;
}

function showApp() { el.authGate.hidden = true; el.app.hidden = false; }

function showAuth(message, kind) {
  el.app.hidden = true;
  el.authGate.hidden = false;
  el.loginMsg.textContent = message || "";
  el.loginMsg.className = "auth-msg" + (kind ? " " + kind : "");
  el.loginPassword.value = "";
  setTimeout(function () { el.loginPassword.focus(); }, 80);
}

el.loginForm.addEventListener("submit", async function (e) {
  e.preventDefault();
  const password = el.loginPassword.value.trim();
  if (!password) {
    el.loginMsg.textContent = "Please enter the access code.";
    el.loginMsg.className = "auth-msg";
    return;
  }
  setBusy(el.loginBtn, true);
  el.loginMsg.textContent = "";
  try {
    await api.login(password);
    showApp();
    await loadLeaderboard();
    toast("Welcome back — leaderboard unlocked.", "ok");
  } catch (err) {
    el.loginMsg.textContent = err.message || "Sign-in failed.";
    el.loginMsg.className = "auth-msg";
  } finally {
    setBusy(el.loginBtn, false);
  }
});

el.logoutBtn.addEventListener("click", async function () {
  try { await api.logout(); } catch (e) { /* ignore */ }
  state.participants = [];
  showAuth("You have been signed out.");
});

/* ============================ data ============================ */
async function loadLeaderboard(opts) {
  const silent = opts && opts.silent;
  if (!silent) { state.loading = true; el.skeleton.hidden = false; el.empty.hidden = true; }
  try {
    const data = await api.leaderboard();
    state.participants = Array.isArray(data.participants) ? data.participants : [];
    state.meta = {
      lastSyncedAt: (data.meta && data.meta.lastSyncedAt) || null,
      syncStatus: (data.meta && data.meta.syncStatus) || "never",
      total: (data.meta && data.meta.total) || state.participants.length,
    };
    el.offlineBanner.hidden = true;
    render();
  } catch (err) {
    if (err instanceof ApiError && err.isAuth) {
      showApp();
      showAuth("Your session expired. Please sign in again.");
      return;
    }
    if (err instanceof ApiError && err.code === "network") {
      el.offlineBanner.hidden = false;
      toast("Could not reach the server. Showing cached data.", "err");
    } else {
      toast(err.message || "Failed to load leaderboard.", "err");
    }
  } finally {
    state.loading = false;
    el.skeleton.hidden = true;
  }
}

el.refreshBtn.addEventListener("click", async function () {
  setBusy(el.refreshBtn, true);
  try {
    await loadLeaderboard({ silent: true });
    toast("Leaderboard refreshed.", "ok");
  } finally {
    setBusy(el.refreshBtn, false);
  }
});

/* ============================ render ============================ */
function sorted() {
  const q = state.query.trim().toLowerCase();
  let rows = state.participants.slice();
  if (q) {
    rows = rows.filter(function (p) {
      return String(p.displayName || "").toLowerCase().indexOf(q) !== -1 ||
             String(p.username || "").toLowerCase().indexOf(q) !== -1;
    });
  }
  const hasRank = function (p) { return typeof p.rank === "number" && p.rank > 0; };
  if (state.sort === "score") {
    rows.sort(function (a, b) { return (b.score == null ? -1 : b.score) - (a.score == null ? -1 : a.score); });
  } else {
    rows.sort(function (a, b) {
      const ar = hasRank(a) ? a.rank : Infinity;
      const br = hasRank(b) ? b.rank : Infinity;
      if (ar !== br) return ar - br;
      return (b.score == null ? -1 : b.score) - (a.score == null ? -1 : a.score);
    });
  }
  return rows;
}

function render() {
  const rows = sorted();
  el.empty.hidden = rows.length > 0;
  document.getElementById("lbTable").style.display = rows.length ? "" : "none";

  el.lbBody.innerHTML = rows.map(function (p) {
    const rank = (typeof p.rank === "number" && p.rank > 0) ? p.rank : null;
    const rankCls = rank === 1 ? "is-top1" : rank === 2 ? "is-top2" : rank === 3 ? "is-top3" : "";
    const score = (p.score == null) ? null : p.score;
    const move = (p.rankChange == null) ? null : p.rankChange;
    const moveHtml = (move === null || move === 0)
      ? '<span class="move-flat">—</span>'
      : (move > 0 ? '<span class="move-up">▲ ' + move + '</span>' : '<span class="move-down">▼ ' + Math.abs(move) + '</span>');
    const ver = p.verificationStatus === "pending"
      ? '<span class="badge-ver pending">pending</span>'
      : p.verificationStatus === "invalid" ? '<span class="badge-ver invalid">not found</span>' : "";
    const handle = '<a class="p-handle" href="https://www.hackerrank.com/' + esc(p.username) + '" target="_blank" rel="noopener noreferrer">@' + esc(p.username) + "</a>" + ver;
    const delBtn = '<button class="row-del" title="Remove participant" aria-label="Remove ' + esc(p.username) + '">' +
      '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">' +
      '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg></button>';
    return '<tr class="' + rankCls + '" data-id="' + esc(p.id) + '">' +
      '<td class="c-rank"><span class="rank-badge">' + (rank == null ? "—" : rank) + "</span></td>" +
      '<td><span class="p-name">' + esc(p.displayName || p.username) + "</span></td>" +
      '<td class="c-user">' + handle + "</td>" +
      '<td class="c-score"><span class="score-val ' + (score ? "" : "zero") + '">' + fmtScore(score) + "</span></td>" +
      '<td class="c-solved"><span class="solved-val">' + (p.problemsSolved == null ? "—" : p.problemsSolved) + "</span></td>" +
      '<td class="c-move">' + moveHtml + "</td>" +
      '<td class="c-act">' + delBtn + "</td>" +
    "</tr>";
  }).join("");

  el.lbBody.querySelectorAll(".row-del").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const id = btn.closest("tr").dataset.id;
      const p = state.participants.find(function (x) { return String(x.id) === String(id); });
      if (!p) return;
      state.pendingDelete = p;
      el.delName.textContent = p.displayName || p.username;
      el.delError.textContent = "";
      el.delPassword.value = "";
      openModal(el.deleteModal);
    });
  });

  renderStats();
  renderPodium();
  renderSync();
}

function renderStats() {
  const ps = state.participants;
  const ranked = ps.filter(function (p) { return typeof p.rank === "number" && p.rank > 0; });
  const scored = ps.filter(function (p) { return typeof p.score === "number"; });
  const bestRank = ranked.length ? Math.min.apply(null, ranked.map(function (p) { return p.rank; })) : null;
  const topScore = scored.length ? Math.max.apply(null, scored.map(function (p) { return p.score; })) : null;
  const avgRank = ranked.length ? ranked.reduce(function (a, p) { return a + p.rank; }, 0) / ranked.length : null;

  $("statTotal").textContent = ps.length;
  $("statBestRank").textContent = bestRank ? "#" + bestRank : "—";
  $("statTopScore").textContent = topScore === null ? "—" : fmtScore(topScore);
  $("statAvgRank").textContent = avgRank === null ? "—" : "#" + avgRank.toFixed(1);
  $("statTotalFoot").textContent = ranked.length ? (ranked.length + " ranked on HackerRank") : "registered in SIET registry";
  $("statBestRankFoot").textContent = bestRank ? "best global position held" : "awaiting first ranked sync";
  $("statTopScoreFoot").textContent = topScore === null ? "awaiting first sync" : "highest points in SIET";
  el.footCount.textContent = ps.length + " participant" + (ps.length === 1 ? "" : "s");
}

function renderPodium() {
  const top = state.participants
    .filter(function (p) { return typeof p.rank === "number" && p.rank > 0; })
    .sort(function (a, b) { return a.rank - b.rank; })
    .slice(0, 3);
  el.podiumWrap.hidden = top.length === 0;
  if (!top.length) { el.podium.innerHTML = ""; return; }

  const order = [1, 0, 2];
  const place = ["p1", "p2", "p3"];
  const medals = ["🥇", "🥈", "🥉"];
  el.podium.innerHTML = order.map(function (idx) {
    const p = top[idx];
    if (!p) return "";
    const chips = [
      '<span class="chip rank">Rank #' + p.rank + "</span>",
      '<span class="chip score">' + fmtScore(p.score) + " pts</span>",
      p.problemsSolved != null ? '<span class="chip">' + p.problemsSolved + " solved</span>" : "",
    ].join("");
    return '<div class="podium-card ' + place[idx] + '" style="animation-delay:' + (idx * 70) + 'ms">' +
      '<div class="medal">' + medals[idx] + "</div>" +
      '<div class="podium-name">' + esc(p.displayName || p.username) + "</div>" +
      '<div class="podium-user">@' + esc(p.username) + "</div>" +
      '<div class="podium-meta">' + chips + "</div>" +
    "</div>";
  }).join("");
}

function renderSync() {
  const iso = state.meta.lastSyncedAt;
  const ago = timeAgo(iso);
  const status = state.meta.syncStatus;
  el.syncText.textContent = ago ? ("synced " + ago) : "never synced";
  let cls = "";
  if (iso) cls = status === "failed" ? "fail" : (ago && ago.indexOf("d") !== -1 ? "stale" : "live");
  el.syncDot.className = "dot " + cls;
  el.footSync.textContent = "Last sync: " + (iso ? new Date(iso).toLocaleString() : "never");
}

/* ============================ search / sort ============================ */
el.search.addEventListener("input", function (e) { state.query = e.target.value; render(); });
document.querySelectorAll(".seg-btn").forEach(function (b) {
  b.addEventListener("click", function () {
    document.querySelectorAll(".seg-btn").forEach(function (x) { x.classList.remove("is-active"); });
    b.classList.add("is-active");
    state.sort = b.dataset.sort;
    render();
  });
});

/* ============================ add participant ============================ */
function openAdd() {
  el.addError.textContent = "";
  el.addUsername.value = "";
  el.addUsername.removeAttribute("aria-invalid");
  openModal(el.addModal);
}
el.addBtn.addEventListener("click", openAdd);
el.emptyAddBtn.addEventListener("click", openAdd);

el.addForm.addEventListener("submit", async function (e) {
  e.preventDefault();
  const username = el.addUsername.value.trim();
  if (!username) {
    el.addError.textContent = "Enter a HackerRank username.";
    el.addUsername.setAttribute("aria-invalid", "true");
    return;
  }
  setBusy(el.addSubmit, true);
  el.addError.textContent = "";
  try {
    await api.addParticipant(username, "web");
    closeModal(el.addModal);
    toast("@" + username + " added to the SIET leaderboard.", "ok");
    await loadLeaderboard({ silent: true });
  } catch (err) {
    if (err instanceof ApiError && err.isAuth) {
      closeModal(el.addModal);
      showAuth("Your session expired. Please sign in again.");
      return;
    }
    el.addError.textContent = err.message || "Could not add participant.";
    el.addUsername.setAttribute("aria-invalid", "true");
  } finally {
    setBusy(el.addSubmit, false);
  }
});

/* ============================ delete participant ============================ */
el.deleteForm.addEventListener("submit", async function (e) {
  e.preventDefault();
  const p = state.pendingDelete;
  if (!p) return;
  const password = el.delPassword.value;
  if (!password) { el.delError.textContent = "Enter the administrator password."; return; }
  setBusy(el.delSubmit, true);
  el.delError.textContent = "";
  try {
    await api.deleteParticipant(p.id, password);
    closeModal(el.deleteModal);
    toast("@" + p.username + " removed from the leaderboard.", "ok");
    state.pendingDelete = null;
    await loadLeaderboard({ silent: true });
  } catch (err) {
    if (err instanceof ApiError && err.isAuth && err.code !== "invalid_admin_password") {
      closeModal(el.deleteModal);
      showAuth("Your session expired. Please sign in again.");
      return;
    }
    el.delError.textContent = err.message || "Could not delete participant.";
  } finally {
    setBusy(el.delSubmit, false);
  }
});

/* ============================ misc ============================ */
document.querySelectorAll("[data-close]").forEach(function (b) {
  b.addEventListener("click", function () { closeModal($(b.dataset.close)); });
});
document.addEventListener("keydown", function (e) {
  if (e.key === "Escape") { closeModal(el.addModal); closeModal(el.deleteModal); }
});
window.addEventListener("offline", function () { el.offlineBanner.hidden = false; });
window.addEventListener("online", function () { el.offlineBanner.hidden = true; loadLeaderboard({ silent: true }); });

setInterval(function () { if (!el.app.hidden) renderSync(); }, 30000);

/* boot */
checkSession();
