document.addEventListener("DOMContentLoaded", () => {
  try {
    const clear = "";

    const params = new URLSearchParams(window.location.search);

    const parseList = (v) =>
      (v || "")
        .split(/[\s,+]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

    const excludedUsers = new Set([
      ...parseList(params.get("twitch_user_ausschließen")),
      ...parseList(params.get("twitch_bot_user_ausschließen")),
    ]);
    const durationSec =
      Number(params.get("twitch_chat_nachrichten_anzeige_dauer")) || 10;

    const channelName = "melilusa";

    const slideDurationMs = 750;
    const slideEasing = "cubic-bezier(0.445, 0.05, 0.55, 0.95)";

    const avatarWaitMs = 1500;
    const avatarFetchTimeoutMs = 4000;
    const avatarDecodeTimeoutMs = 3000;
    const avatarRetryMs = 30000;

    const emoteFetchTimeoutMs = 5000;
    const emoteWaitMs = 2000;
    const emoteRefreshMs = 30 * 60 * 1000;

    const robotoBold = getComputedStyle(document.documentElement)
      .getPropertyValue("--font-family-var")
      .trim();

    const twitchChatBoxDiv = document.getElementById(
      "twitchChatBoxContainerId",
    );

    const securityEvents = ["copy", "dragstart", "keydown", "select"];

    const twitchBadgeIds = {
      broadcaster: {
        id: "5527c58c-fb7d-422d-b71b-f309dcb85cc1",
        name: "Broadcaster",
      },
      moderator: {
        id: "3267646d-33f0-4b17-b3df-f923a41db1d0",
        name: "Moderator",
      },
      vip: { id: "b817aba4-fad8-49e2-b88a-7cc744dfa6ec", name: "VIP" },
    };

    const messageQueue = [];
    const maxQueue = 30;
    const avatarCache = new Map();
    const avatarFailedAt = new Map();
    let queueRunning = false;

    let breatheBlur = 10;
    let breatheDirection = 1;

    const thirdPartyEmotes = new Map();
    let channelId = "";
    let emotesReady = Promise.resolve();

    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    function createEl(tag, className, parent) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (parent) parent.appendChild(element);
      return element;
    }

    function securityToken(element) {
      if (!element) return;

      securityEvents.forEach((event) =>
        element.addEventListener(event, (e) => e.preventDefault()),
      );

      Object.assign(element.style, {
        fontFamily: robotoBold,
        webkitUserSelect: "none",
        userSelect: "none",
        cursor: "default",
        pointerEvents: "none",
      });
    }

    function activeMessages() {
      return Array.from(twitchChatBoxDiv.children).filter((c) => !c._removing);
    }

    function trimOverflowToken() {
      const list = activeMessages();
      const limit = twitchChatBoxDiv.clientHeight;
      let total = list.reduce((sum, el) => sum + el.offsetHeight, 0);

      while (list.length > 1 && total > limit) {
        const oldest = list.shift();
        total -= oldest.offsetHeight;
        twitchRemoveMsg(oldest);
      }
    }

    function twitchFlipToken(mutate) {
      const items = Array.from(twitchChatBoxDiv.children);
      const first = new Map(
        items.map((el) => [el, el.getBoundingClientRect().top]),
      );

      items.forEach((el) => el._flip && el._flip.cancel());

      mutate();

      items.forEach((el) => {
        if (!el.isConnected) return;

        const dy = first.get(el) - el.getBoundingClientRect().top;
        if (Math.abs(dy) < 1) return;

        el._flip = el.animate(
          [
            { transform: `translateY(${dy}px)` },
            { transform: "translateY(0)" },
          ],
          { duration: slideDurationMs, easing: slideEasing, composite: "add" },
        );
      });
    }

    function chatElementSlideInOut(element, slideIn) {
      try {
        element.classList.remove(
          "chat-message-slide-left",
          "chat-message-slide-top",
        );
        element.classList.add(
          slideIn ? "chat-message-slide-left" : "chat-message-slide-top",
        );
      } catch (error) {
        console.error("Fehler beim rein & raus Sliden:", error);
      }
    }

    function twitchRemoveMsg(element, instant) {
      if (!element || element._removing) return;
      element._removing = true;

      const finish = () => {
        (element._intervalIds || []).forEach((id) => clearInterval(id));
        twitchFlipToken(() => element.remove());
      };

      if (instant) {
        finish();
        return;
      }

      chatElementSlideInOut(element, false);
      setTimeout(finish, slideDurationMs);
    }

    function randomFilterColor(element) {
      breatheBlur += breatheDirection;
      if (breatheBlur >= 11) breatheDirection = -1;
      if (breatheBlur <= 2) breatheDirection = 1;

      const rnd = () => Math.floor(Math.random() * 256);

      element.style.filter = `drop-shadow(0 0 ${breatheBlur}px rgba(${rnd()}, ${rnd()}, ${rnd()}, 0.95))`;
    }

    async function fetchWithTimeout(url, timeoutMs) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url, { signal: controller.signal });
        return res.ok ? res : null;
      } catch (error) {
        console.error(
          error.name === "AbortError"
            ? `Zeitlimit von ${timeoutMs} ms überschritten:`
            : "Abruf fehlgeschlagen:",
          url,
        );
        return null;
      } finally {
        clearTimeout(timer);
      }
    }

    async function fetchJsonToken(url) {
      const res = await fetchWithTimeout(url, emoteFetchTimeoutMs);
      if (!res) return null;

      try {
        return await res.json();
      } catch (error) {
        console.error("Ungültiges JSON von:", url, error);
        return null;
      }
    }

    async function fetchTwitchProfileImgToken(twitchUser) {
      const res = await fetchWithTimeout(
        `https://decapi.me/twitch/avatar/${encodeURIComponent(twitchUser)}`,
        avatarFetchTimeoutMs,
      );

      if (res) {
        try {
          const url = (await res.text()).trim();
          if (url.startsWith("https://")) return url;
        } catch (error) {
          console.error("Fehler beim Lesen der DecApi-Antwort:", error);
        }
      }

      return clear;
    }

    function twitchAvatarToken(twitchUser) {
      const key = String(twitchUser).toLowerCase();

      if (avatarCache.has(key)) return avatarCache.get(key);

      const failedAt = avatarFailedAt.get(key);
      if (failedAt && Date.now() - failedAt < avatarRetryMs) {
        return Promise.resolve(clear);
      }

      if (avatarCache.size > 200) avatarCache.clear();

      const promise = (async () => {
        const url = await fetchTwitchProfileImgToken(twitchUser);

        if (!url) {
          avatarCache.delete(key);
          avatarFailedAt.set(key, Date.now());
          return clear;
        }

        avatarFailedAt.delete(key);

        try {
          const preload = new Image();
          preload.src = url;
          await Promise.race([preload.decode(), wait(avatarDecodeTimeoutMs)]);
        } catch {}

        return url;
      })();

      avatarCache.set(key, promise);
      return promise;
    }

    const bttvImg = (id) => {
      const base = `https://cdn.betterttv.net/emote/${id}`;
      return {
        src: `${base}/2x.webp`,
        srcset: `${base}/1x.webp 1x, ${base}/2x.webp 2x, ${base}/3x.webp 3x`,
      };
    };

    const seventvImg = (id) => {
      const base = `https://cdn.7tv.app/emote/${id}`;
      return {
        src: `${base}/2x.webp`,
        srcset: `${base}/1x.webp 1x, ${base}/2x.webp 2x, ${base}/4x.webp 4x`,
      };
    };

    function addBttv(target, list) {
      (Array.isArray(list) ? list : []).forEach((emote) => {
        if (emote && emote.id && emote.code) {
          target.set(emote.code, bttvImg(emote.id));
        }
      });
    }

    function addSeventv(target, emotes) {
      (Array.isArray(emotes) ? emotes : []).forEach((emote) => {
        if (emote && emote.id && emote.name) {
          target.set(emote.name, seventvImg(emote.id));
        }
      });
    }

    async function loadEmotesToken() {
      const next = new Map();

      const [bttvGlobal, seventvGlobal, bttvChannel, seventvChannel] =
        await Promise.all([
          fetchJsonToken("https://api.betterttv.net/3/cached/emotes/global"),
          fetchJsonToken("https://7tv.io/v3/emote-sets/global"),
          channelId
            ? fetchJsonToken(
                `https://api.betterttv.net/3/cached/users/twitch/${channelId}`,
              )
            : null,
          channelId
            ? fetchJsonToken(`https://7tv.io/v3/users/twitch/${channelId}`)
            : null,
        ]);

      addBttv(next, bttvGlobal);
      addSeventv(next, seventvGlobal && seventvGlobal.emotes);
      if (bttvChannel) {
        addBttv(next, bttvChannel.channelEmotes);
        addBttv(next, bttvChannel.sharedEmotes);
      }
      addSeventv(
        next,
        seventvChannel &&
          seventvChannel.emote_set &&
          seventvChannel.emote_set.emotes,
      );

      if (next.size) {
        thirdPartyEmotes.clear();
        next.forEach((value, key) => thirdPartyEmotes.set(key, value));
      }
    }

    async function initEmotesToken() {
      const res = await fetchWithTimeout(
        `https://decapi.me/twitch/id/${encodeURIComponent(channelName)}`,
        emoteFetchTimeoutMs,
      );

      if (res) {
        try {
          const id = (await res.text()).trim();
          if (/^\d+$/.test(id)) channelId = id;
        } catch {}
      }

      await loadEmotesToken();
    }

    function twitchEnqueueToken(user, message, emotes, badgeKeys) {
      if (messageQueue.length >= maxQueue) messageQueue.shift();

      messageQueue.push({
        user,
        message,
        emotes,
        badges: badgeKeys.map((key) => twitchBadgeIds[key]).filter(Boolean),
        avatarPromise: twitchAvatarToken(user),
      });

      twitchQueueToken();
    }

    async function twitchQueueToken() {
      if (queueRunning) return;
      queueRunning = true;

      try {
        while (messageQueue.length) {
          const item = messageQueue.shift();

          await Promise.race([emotesReady, wait(emoteWaitMs)]);

          item.avatar = await Promise.race([
            item.avatarPromise,
            wait(avatarWaitMs).then(() => clear),
          ]);

          twitchCreateElementMsg(item);

          await wait(
            Math.max(120, Math.min(400, 1500 / (messageQueue.length + 1))),
          );
        }
      } catch (error) {
        console.error("Fehler in der Warteschlange:", error);
      } finally {
        queueRunning = false;
      }
    }

    function twitchCreateElementMsg({
      user,
      message,
      emotes,
      badges,
      avatar,
      avatarPromise,
    }) {
      try {
        const intervalIds = [];
        const glow = (element) =>
          intervalIds.push(setInterval(() => randomFilterColor(element), 1000));

        const messageEl = createEl("div", "twitch-profile-message-container");
        messageEl._intervalIds = intervalIds;

        const imgBgEl = createEl(
          "div",
          "twitch-profile-img-bg-container",
          messageEl,
        );
        const profileBgEl = createEl(
          "div",
          "twitch-profile-bg-container",
          imgBgEl,
        );
        glow(profileBgEl);

        const addProfileImg = (url) => {
          const imgEl = createEl("img", "twitch-profile-img", profileBgEl);
          imgEl.width = 300;
          imgEl.height = 300;
          imgEl.alt = user;
          imgEl.loading = "eager";
          imgEl.decoding = "async";
          imgEl.addEventListener("error", (error) =>
            console.error(
              "Profilbild konnte nicht geladen werden:",
              url,
              error,
            ),
          );
          imgEl.src = url;

          profileBgEl.style.visibility = "visible";
          profileBgEl.style.opacity = "1";
        };

        if (avatar) {
          addProfileImg(avatar);
        } else {
          profileBgEl.style.visibility = "hidden";
          profileBgEl.style.opacity = "0";

          avatarPromise.then((lateUrl) => {
            if (lateUrl && profileBgEl.isConnected) addProfileImg(lateUrl);
            else if (!lateUrl)
              console.error("Kein Profilbild gefunden für:", user);
          });
        }

        const nameRowEl = createEl(
          "div",
          "twitch-profile-img-name-container",
          messageEl,
        );
        const badgeWrapEl = createEl(
          "div",
          "twitch-badge-img-container",
          nameRowEl,
        );

        badges.forEach((badge) => {
          const badgeEl = createEl("img", "twitch-badge-img", badgeWrapEl);
          badgeEl.srcset = [1, 2, 3]
            .map(
              (n, i) =>
                `https://static-cdn.jtvnw.net/badges/v1/${badge.id}/${n} ${[1, 2, 4][i]}x`,
            )
            .join(", ");
          badgeEl.alt = badge.name;
          badgeEl.loading = "eager";
          glow(badgeEl);
          securityToken(badgeEl);
        });

        const nameWrapEl = createEl(
          "div",
          "twitch-profile-name-container",
          nameRowEl,
        );
        const nameEl = createEl("h1", "twitch-profile-name-h-one", nameWrapEl);
        nameEl.textContent = user;
        glow(nameEl);

        const msgWrapEl = createEl(
          "div",
          "twitch-profile-message-emojie-container",
          messageEl,
        );
        const msgEl = createEl("p", "twitch-profile-message-p", msgWrapEl);
        glow(msgEl);

        const appendText = (text) => {
          text.split(/(\s+)/).forEach((part) => {
            if (!part) return;

            const emote = thirdPartyEmotes.get(part);
            if (!emote) {
              msgEl.append(part);
              return;
            }

            const emoteEl = createEl("img", "twitch-emojie-img", msgEl);
            emoteEl.decoding = "async";
            emoteEl.loading = "eager";
            emoteEl.srcset = emote.srcset;
            emoteEl.src = emote.src;
            emoteEl.alt = part;
            randomFilterColor(emoteEl);
            glow(emoteEl);
            securityToken(emoteEl);
          });
        };

        if (message) {
          const chars = Array.from(message);
          const parts = [];

          Object.entries(emotes).forEach(([emoteId, ranges]) => {
            ranges.forEach((range) => {
              const [s, e] = range.split("-").map(Number);
              parts.push({ s, e, emoteId });
            });
          });
          parts.sort((a, b) => a.s - b.s);

          let pos = 0;

          parts.forEach(({ s, e, emoteId }) => {
            if (s < pos) return;

            appendText(chars.slice(pos, s).join(""));
            pos = e + 1;

            const base = `https://static-cdn.jtvnw.net/emoticons/v2/${emoteId}/default/dark`;
            const emoteEl = createEl("img", "twitch-emojie-img", msgEl);
            emoteEl.decoding = "async";
            emoteEl.loading = "eager";
            emoteEl.srcset = `${base}/1.0 1x, ${base}/2.0 2x, ${base}/4.0 4x`;
            emoteEl.src = `${base}/2.0`;
            emoteEl.alt = chars.slice(s, e + 1).join("");
            randomFilterColor(emoteEl);
            glow(emoteEl);
            securityToken(emoteEl);
          });

          appendText(chars.slice(pos).join(""));
        }

        [
          messageEl,
          imgBgEl,
          profileBgEl,
          nameRowEl,
          badgeWrapEl,
          nameWrapEl,
          msgWrapEl,
          nameEl,
          msgEl,
        ].forEach(securityToken);

        twitchFlipToken(() => {
          twitchChatBoxDiv.appendChild(messageEl);
          trimOverflowToken();
        });
        chatElementSlideInOut(messageEl, true);

        setTimeout(() => twitchRemoveMsg(messageEl), durationSec * 1000);
      } catch (error) {
        console.error(
          "Fehler beim erstellen des Twitch Nachrichten Element:",
          error,
        );
      }
    }

    function headStyleToken() {
      try {
        let style = document.querySelector("style");
        if (!style) {
          style = document.createElement("style");
          document.head.appendChild(style);
        }

        const lock = `
            -webkit-user-select: none;
            user-select: none;
            cursor: default;
            pointer-events: none;`;

        style.innerHTML = `
          .twitch-profile-img[alt="melilusa"],
          .twitch-badge-img[alt="Broadcaster"],
          .twitch-emojie-img {
            font-size: 0px;
            color: rgba(0, 0, 0, 0);
            text-shadow: none;
            text-decoration: none;
          }

          .chat-message-slide-left {
            animation: chat-message-slide-left ${slideDurationMs}ms ${slideEasing} forwards;
            ${lock}
          }

          @keyframes chat-message-slide-left {
            from { transform: translateX(60%); opacity: 0; }
            to   { transform: translateX(0);   opacity: 1; }
          }

          .chat-message-slide-top {
            animation: chat-message-slide-top ${slideDurationMs}ms ${slideEasing} forwards;
            ${lock}
          }

          @keyframes chat-message-slide-top {
            from { transform: translateY(0);     opacity: 1; }
            to   { transform: translateY(-60px); opacity: 0; }
          }
        `;
      } catch (error) {
        console.error("Fehler beim Head-Style Tag:", error);
      }
    }

    function twitchComfyJsToken() {
      ComfyJS.Init(channelName);

      ComfyJS.onChat = (user, message, flags, self, extra) => {
        if (excludedUsers.has(String(user).toLowerCase())) return;

        if (!channelId && extra && /^\d+$/.test(String(extra.roomId || ""))) {
          channelId = String(extra.roomId);
          emotesReady = loadEmotesToken();
        }

        const badgeKeys = Object.keys((extra && extra.userBadges) || {});
        if (flags && flags.broadcaster && !badgeKeys.includes("broadcaster")) {
          badgeKeys.push("broadcaster");
        }

        twitchEnqueueToken(
          user,
          message,
          (extra && extra.messageEmotes) || {},
          badgeKeys,
        );
      };

      ComfyJS.onCommand = (user, command, message, flags) => {
        if (command === "clear" && flags && (flags.broadcaster || flags.mod)) {
          messageQueue.length = 0;
          Array.from(twitchChatBoxDiv.children).forEach((child) =>
            twitchRemoveMsg(child),
          );
        }
      };
    }

    window.twitchCreateTestMsg = (user, message, emotes, badgeKeys) =>
      twitchEnqueueToken(user, message, emotes || {}, badgeKeys || []);

    securityToken(document.body);
    securityToken(twitchChatBoxDiv);
    headStyleToken();
    window.addEventListener("resize", trimOverflowToken);

    emotesReady = initEmotesToken();
    setInterval(() => {
      emotesReady = loadEmotesToken();
    }, emoteRefreshMs);

    twitchComfyJsToken();
  } catch (error) {
    console.error("Haupt-Fehler:", error);
  }
});
