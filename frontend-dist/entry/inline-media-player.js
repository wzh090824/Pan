(() => {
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

  function enhanceDialog(dialog) {
    if (!(dialog instanceof HTMLElement) || dialog.offsetParent === null) {
      return;
    }

    const source = dialog.querySelector("#pane-originUrl input")?.value?.trim() || "";
    const kind = getMediaKind(source, dialog.innerText || "");
    const body = dialog.querySelector(".el-dialog__body");
    let player = dialog.querySelector(`:scope > .el-dialog__body > [${playerAttribute}]`);

    if (!source || !kind) {
      player?.remove();
      return;
    }

    if (!player) {
      player = createPlayer(kind, source);
      body?.prepend(player);
      return;
    }

    if (player.dataset.mediaSource !== source || player.firstElementChild?.textContent !==
        (kind === "audio" ? "音频在线播放" : "视频在线播放")) {
      player.replaceWith(createPlayer(kind, source));
    }
  }

  function enhanceAll() {
    document.querySelectorAll(".el-dialog.file-detail-dialog").forEach(enhanceDialog);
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
    new MutationObserver(scheduleEnhance).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "style", "class"],
    });
    window.setInterval(enhanceAll, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
