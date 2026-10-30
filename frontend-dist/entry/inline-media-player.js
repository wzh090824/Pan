(() => {
  if (window.__panInlineMediaPlayerLoaded) {
    return;
  }
  window.__panInlineMediaPlayerLoaded = true;

  const audioExtensions = new Set([
    "aac", "aiff", "alac", "amr", "ape", "au", "flac", "m4a", "m4b", "m4p",
    "m4r", "mid", "midi", "mp3", "oga", "ogg", "opus", "ra", "ram", "wav", "wma",
  ]);
  const videoExtensions = new Set([
    "3g2", "3gp", "3gp2", "3gpp", "3gpp2", "avi", "flv", "m2ts", "m2v", "m4v",
    "mkv", "mov", "mp4", "mpe", "mpeg", "mpg", "mts", "rm", "rmvb", "ts", "vob",
    "webm", "wmv",
  ]);
  const playerAttribute = "data-pan-inline-player";

  function encodeBase64Url(value) {
    const bytes = new TextEncoder().encode(value);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function getPlaybackUrl(source) {
    try {
      const url = new URL(source, window.location.href);
      if (url.origin !== window.location.origin || !url.pathname.startsWith("/file/")) {
        return source;
      }
      const fileId = decodeURIComponent(url.pathname.slice("/file/".length));
      return `/play/${encodeBase64Url(fileId)}${url.search}`;
    } catch {
      return source;
    }
  }

  function getMediaKind(source, dialogText) {
    let pathname = "";
    try {
      pathname = new URL(source, window.location.href).pathname;
    } catch {
      return "";
    }

    const extension = (pathname.match(/\.([^./]+)$/)?.[1] || "").toLowerCase();
    if (audioExtensions.has(extension) || /(?:^|\n)文件类型\s+audio\//i.test(dialogText)) {
      return "audio";
    }
    if (videoExtensions.has(extension) || /(?:^|\n)文件类型\s+video\//i.test(dialogText)) {
      return "video";
    }
    return "";
  }

  function createPlayer(kind, source) {
    const playbackUrl = getPlaybackUrl(source);
    const container = document.createElement("section");
    container.setAttribute(playerAttribute, "true");
    container.dataset.mediaSource = source;
    container.setAttribute("aria-label", kind === "audio" ? "音频在线播放" : "视频在线播放");
    container.style.cssText = [
      "margin:0 0 18px",
      "padding:14px",
      "border:1px solid rgba(76,175,80,.28)",
      "border-radius:12px",
      "background:rgba(76,175,80,.06)",
    ].join(";");

    const heading = document.createElement("div");
    heading.textContent = kind === "audio" ? "音频在线播放" : "视频在线播放";
    heading.style.cssText = "font-size:14px;font-weight:600;margin:0 0 10px";

    const media = document.createElement(kind);
    media.controls = true;
    media.preload = "metadata";
    media.src = playbackUrl;
    media.style.cssText = "width:100%;max-height:min(56vh,520px);display:block";
    if (kind === "video") {
      media.playsInline = true;
    }

    const message = document.createElement("div");
    message.hidden = true;
    message.setAttribute("role", "status");
    message.textContent = "浏览器暂时无法加载此文件。请确认媒体格式受浏览器支持，并检查源文件所在的存储渠道是否在线。";
    message.style.cssText = "margin-top:8px;font-size:13px;color:#c45656";
    media.addEventListener("error", () => {
      message.hidden = false;
    });

    container.append(heading, media, message);
    return container;
  }

  function stopMedia(media) {
    if (!(media instanceof HTMLMediaElement)) {
      return;
    }
    try {
      media.pause();
    } catch {
      // The element may already be detached.
    }
    media.autoplay = false;
    media.muted = true;
    media.removeAttribute("src");
    media.querySelectorAll("source").forEach(source => source.remove());
    try {
      media.load();
    } catch {
      // Loading a detached element is harmless.
    }
  }

  function removePlayer(player) {
    player.querySelectorAll("audio, video").forEach(stopMedia);
    player.remove();
  }

  function removeOtherMedia(container, keepPlayer) {
    container.querySelectorAll("audio, video").forEach(media => {
      if (keepPlayer?.contains(media)) {
        return;
      }
      stopMedia(media);
      media.remove();
    });
  }

  function getActivePlayer() {
    const visibleDialogs = [...document.querySelectorAll(".el-dialog.file-detail-dialog")]
      .filter(dialog => dialog instanceof HTMLElement && dialog.offsetParent !== null);
    return visibleDialogs.at(-1)?.querySelector(`[${playerAttribute}]`) || null;
  }

  function enforceSinglePlayback(activePlayer) {
    document.querySelectorAll(`[${playerAttribute}]`).forEach(player => {
      if (player !== activePlayer) {
        removePlayer(player);
      }
    });
    removeOtherMedia(document, activePlayer);
  }

  function enhanceDialog(dialog, isActive) {
    const players = [...dialog.querySelectorAll(`[${playerAttribute}]`)];
    if (!isActive) {
      players.forEach(removePlayer);
      removeOtherMedia(dialog, null);
      return;
    }

    let player = players.shift() || null;
    players.forEach(removePlayer);

    const source = dialog.querySelector("#pane-originUrl input")?.value?.trim() || "";
    const kind = getMediaKind(source, dialog.innerText || "");
    const body = dialog.querySelector(".el-dialog__body");

    if (!source || !kind) {
      if (player) {
        removePlayer(player);
      }
      removeOtherMedia(dialog, null);
      return;
    }

    if (!body) {
      return;
    }

    if (!player) {
      player = createPlayer(kind, source);
      body.prepend(player);
    }

    if (player.dataset.mediaSource !== source || player.firstElementChild?.textContent !==
        (kind === "audio" ? "音频在线播放" : "视频在线播放")) {
      const previousPlayer = player;
      player = createPlayer(kind, source);
      previousPlayer.replaceWith(player);
      removePlayer(previousPlayer);
    }

    if (player.parentElement !== body) {
      body.prepend(player);
    }
    removeOtherMedia(dialog, player);
  }

  function enhanceAll() {
    const visibleDialogs = [...document.querySelectorAll(".el-dialog.file-detail-dialog")]
      .filter(dialog => dialog instanceof HTMLElement && dialog.offsetParent !== null);
    const activeDialog = visibleDialogs.at(-1) || null;
    visibleDialogs.forEach(dialog => enhanceDialog(dialog, dialog === activeDialog));
    enforceSinglePlayback(activeDialog?.querySelector(`[${playerAttribute}]`) || null);
  }

  let pending = false;
  function scheduleEnhance() {
    if (pending) {
      return;
    }
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      enhanceAll();
    });
  }

  function start() {
    enhanceAll();
    document.addEventListener("play", event => {
      const activePlayer = getActivePlayer();
      if (event.target instanceof HTMLMediaElement && !activePlayer?.contains(event.target)) {
        stopMedia(event.target);
        event.target.remove();
        scheduleEnhance();
      }
    }, true);
    new MutationObserver(scheduleEnhance).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "class"],
    });
    window.setInterval(enhanceAll, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
