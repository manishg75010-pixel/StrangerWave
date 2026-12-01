
const express = require("express");
const http = require("http");
const path = require("path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  maxHttpBufferSize: 8e6
});

const PORT = process.env.PORT || 3000;
const SEARCH_TIMEOUT = 30_000;
const BOT_REPLY_DELAY = 600;
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

const waitingUsers = new Set();
const partners = new Map();
const searchTimers = new Map();
const botTimers = new Map();

// Stable browser user ID -> active socket
const activeUsers = new Map();

let nextUserNumber = 1;

function cleanName(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[<>]/g, "").trim().slice(0, 24);
}

function cleanUserId(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
}

function broadcastOnlineCount() {
  io.emit("online-count", io.engine.clientsCount);
}

function broadcastUserStatus(userId, online) {
  if (!userId) return;

  io.emit("user-presence", {
    userId,
    online
  });
}

function clearSearchTimer(id) {
  const timer = searchTimers.get(id);
  if (timer) clearTimeout(timer);
  searchTimers.delete(id);
}

function clearBotTimer(id) {
  const timer = botTimers.get(id);
  if (timer) clearTimeout(timer);
  botTimers.delete(id);
}

function removeFromWaiting(id) {
  waitingUsers.delete(id);
  clearSearchTimer(id);
}

function endBotChat(socket) {
  clearBotTimer(socket.id);
  socket.data.botMode = false;
  socket.data.botReplyIndex = 0;
}

function disconnectPartner(socket, notifyPartner = true) {
  const partnerId = partners.get(socket.id);
  if (!partnerId) return;

  partners.delete(socket.id);
  partners.delete(partnerId);

  const partner = io.sockets.sockets.get(partnerId);

  if (partner) {
    endBotChat(partner);
    partner.emit("partner-left");
    partner.emit("status", "Stranger disconnected.");
  }

  if (notifyPartner) socket.emit("partner-left");
}

function getBotReply(message, socket) {
  const text = message.toLowerCase().trim();
  const clean = text.replace(/[^\p{L}\p{N}\s]/gu, "");

  if (/\b(hi|hello|hey|hii|namaste|नमस्ते|हेलो)\b/.test(clean))
    return "Hey! 😊 How are you doing today?";

  if (/\bhow are you\b|\bhow r u\b|\bhow about you\b/.test(clean))
    return "I'm doing well, thanks for asking! 😊 What are you up to?";

  if (/\byour name\b|\bwho are you\b|\bare you real\b/.test(clean))
    return "I'm StrangerWave's virtual companion, not a real person. 😊";

  if (/\bwhere are you from\b|\bwhere do you live\b/.test(clean))
    return "I'm a virtual companion, so I don't have a physical hometown. Where are you from?";

  if (/\bwhat do you like\b|\byour hobbies\b|\bhobby\b/.test(clean))
    return "I enjoy friendly conversations! What do you like doing in your free time?";

  if (/\bsad\b|\bupset\b|\blonely\b|\bbad day\b/.test(clean))
    return "I'm sorry you're feeling that way. 💙 Want to tell me a little more about it?";

  if (/\bjoke\b|\bmake me laugh\b/.test(clean))
    return "Why did the computer go to the doctor? It had a virus! 😄";

  if (/\bthank you\b|\bthanks\b/.test(clean))
    return "You're welcome! 😊 What else would you like to talk about?";

  if (/\bbye\b|\bgoodbye\b|\bsee you\b/.test(clean))
    return "It was nice chatting with you! 👋 Press Next Stranger whenever you want to start again.";

  if (/\b(age|old are you)\b/.test(clean))
    return "I don't have a human age because I'm a virtual companion. 😊";

  const replies = [
    "That's interesting! Tell me a little more. 😊",
    "I see! What made you think about that?",
    "Really? I'd like to hear more about it.",
    "Nice! What else is on your mind?",
    "Interesting point. How has your day been so far?"
  ];

  const index = socket.data.botReplyIndex || 0;
  socket.data.botReplyIndex = index + 1;
  return replies[index % replies.length];
}

function startBotChat(socket) {
  if (!socket.connected) return;

  removeFromWaiting(socket.id);

  if (partners.has(socket.id)) disconnectPartner(socket, false);

  socket.data.botMode = true;
  socket.data.botReplyIndex = 0;

  socket.emit("matched");
  socket.emit("chat-message", {
  id: `bot-welcome-${Date.now()}`,
  text: "Hi! 👋",
  senderName: "StrangerWave Bot"
});

}

function findStranger(socket, profile = {}) {
  removeFromWaiting(socket.id);
  clearBotTimer(socket.id);
  disconnectPartner(socket);
  endBotChat(socket);

  socket.data.profile = {
    ageRange: String(profile.ageRange || ""),
    gender: String(profile.gender || "")
  };

  for (const waitingId of waitingUsers) {
    const waitingSocket = io.sockets.sockets.get(waitingId);

    if (!waitingSocket || waitingId === socket.id) {
      removeFromWaiting(waitingId);
      continue;
    }

    if (partners.has(waitingId) || waitingSocket.data.botMode) {
      removeFromWaiting(waitingId);
      continue;
    }

    removeFromWaiting(waitingId);

    partners.set(socket.id, waitingId);
    partners.set(waitingId, socket.id);

    socket.data.botMode = false;
    waitingSocket.data.botMode = false;

    socket.emit("matched", {
      partnerName: waitingSocket.data.displayName,
      partnerUserId: waitingSocket.data.userId || ""
    });

    waitingSocket.emit("matched", {
      partnerName: socket.data.displayName,
      partnerUserId: socket.data.userId || ""
    });

    socket.emit("status", "Connected to a stranger!");
    waitingSocket.emit("status", "Connected to a stranger!");
    return;
  }

  waitingUsers.add(socket.id);
  socket.emit("status", "Searching for a stranger…");

  const timer = setTimeout(() => {
    searchTimers.delete(socket.id);
    if (waitingUsers.has(socket.id)) startBotChat(socket);
  }, SEARCH_TIMEOUT);

  searchTimers.set(socket.id, timer);
}

// Send a private message to a saved Chat List user.
function sendDirectMessage(socket, message, type) {
  const targetUserId = cleanUserId(message?.toUserId);
  const id = String(message?.id || "").slice(0, 100);

  if (!targetUserId || !id) return;

  const targetSocketId = activeUsers.get(targetUserId);
  const targetSocket = targetSocketId
    ? io.sockets.sockets.get(targetSocketId)
    : null;

  if (!targetSocket || !targetSocket.connected) {
    socket.emit("direct-message-status", {
      id,
      status: "failed",
      error: "User is offline."
    });
    return;
  }

  // A receiver's block list is enforced by the server for both text and images.
  if (
    socket.data.userId &&
    targetSocket.data.blockedUserIds instanceof Set &&
    targetSocket.data.blockedUserIds.has(socket.data.userId)
  ) {
    socket.emit("direct-message-status", {
      id,
      status: "failed",
      error: "This user does not accept your direct messages."
    });
    return;
  }

  if (type === "text") {
    const text = typeof message.text === "string"
      ? message.text.trim()
      : "";

    if (!text || text.length > 1000) return;

    targetSocket.emit("direct-chat-message", {
      id,
      text,
      type: "text",
      senderUserId: socket.data.userId,
      senderName: socket.data.displayName
    });
  }

  if (type === "image") {
    const image = message.image;

    if (
      typeof image !== "string" ||
      !/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(image)
    ) {
      socket.emit("direct-message-status", {
        id,
        status: "failed",
        error: "Invalid image."
      });
      return;
    }

    if (Buffer.byteLength(image, "utf8") > MAX_IMAGE_SIZE) {
      socket.emit("direct-message-status", {
        id,
        status: "failed",
        error: "Image is too large. Maximum size is 5 MB."
      });
      return;
    }

    targetSocket.emit("direct-chat-message", {
      id,
      type: "image",
      image,
      senderUserId: socket.data.userId,
      senderName: socket.data.displayName
    });
  }

  socket.emit("direct-message-status", {
    id,
    status: "sent"
  });
}

io.on("connection", (socket) => {
  socket.data.botMode = false;
  socket.data.botReplyIndex = 0;
  socket.data.displayName = `User ${nextUserNumber++}`;
  socket.data.userId = "";
  socket.data.blockedUserIds = new Set();

  socket.emit("your-name", socket.data.displayName);
  socket.emit("status", "Ready to chat. Press Find Stranger.");
  broadcastOnlineCount();

  // Register a stable ID created by the browser.
  socket.on("register-user", (value, callback) => {
    const userId = cleanUserId(value);

    if (!userId || userId.length < 8) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "Invalid user ID." });
      }
      return;
    }

    const oldSocketId = activeUsers.get(userId);

    if (oldSocketId && oldSocketId !== socket.id) {
      const oldSocket = io.sockets.sockets.get(oldSocketId);

      if (oldSocket) {
        oldSocket.data.userId = "";
        oldSocket.emit("session-replaced");
      }
    }

    socket.data.userId = userId;
    activeUsers.set(userId, socket.id);

    socket.emit("user-registration", {
      ok: true,
      userId
    });

    broadcastUserStatus(userId, true);

    if (typeof callback === "function") {
      callback({ ok: true, userId });
    }
  });

  // Ask the other user's active browser to erase this pair's local chat history.
  // If that user is offline, their next random match clears the history on match.
  socket.on("clear-user-history", (value) => {
    const partnerUserId = cleanUserId(value);
    if (!partnerUserId || !socket.data.userId) return;

    const targetSocketId = activeUsers.get(partnerUserId);
    const targetSocket = targetSocketId
      ? io.sockets.sockets.get(targetSocketId)
      : null;

    if (targetSocket && targetSocket.connected) {
      targetSocket.emit("clear-chat-history", {
        partnerUserId: socket.data.userId
      });
    }
  });

  // Keep the user's blocked contacts on the server so Direct Messages are rejected.
  socket.on("set-blocked-users", (userIds) => {
    if (!Array.isArray(userIds)) return;
    socket.data.blockedUserIds = new Set(
      userIds.slice(0, 100).map(cleanUserId).filter(Boolean)
    );
  });

  // Check whether a saved user is online.
  socket.on("check-user-presence", (userIds) => {
    if (!Array.isArray(userIds)) return;

    const result = {};

    for (const value of userIds.slice(0, 100)) {
      const userId = cleanUserId(value);
      const socketId = activeUsers.get(userId);
      result[userId] = Boolean(
        socketId && io.sockets.sockets.get(socketId)?.connected
      );
    }

    socket.emit("user-presence-list", result);
  });

  socket.on("set-name", (value, callback) => {
    const name = cleanName(value);

    if (!name) {
      if (typeof callback === "function")
        callback({ ok: false, error: "Please enter a valid name." });
      return;
    }

    socket.data.displayName = name;

    if (typeof callback === "function") callback({ ok: true, name });
  });

  socket.on("find-stranger", (profile) => {
    findStranger(socket, profile || {});
  });

  socket.on("next-stranger", (profile) => {
    findStranger(socket, profile || {});
  });

  // Existing random-chat text messages.
  socket.on("chat-message", (message) => {
    if (!message || typeof message !== "object") return;

    const id = String(message.id || "").slice(0, 100);
    const text = typeof message.text === "string"
      ? message.text.trim()
      : "";

    if (!id || !text || text.length > 1000) return;

    if (socket.data.botMode) {
      socket.emit("message-status", { id, status: "sent" });

      clearBotTimer(socket.id);

      const timer = setTimeout(() => {
        botTimers.delete(socket.id);

        if (socket.connected && socket.data.botMode) {
          socket.emit("chat-message", {
            id: `bot-${Date.now()}`,
            text: getBotReply(text, socket),
            senderName: "StrangerWave Bot"
          });
        }
      }, BOT_REPLY_DELAY);

      botTimers.set(socket.id, timer);
      return;
    }

    const partnerId = partners.get(socket.id);

    if (!partnerId) {
      socket.emit("message-status", { id, status: "failed" });
      return;
    }

    const partner = io.sockets.sockets.get(partnerId);

    if (!partner || !partner.connected) {
      disconnectPartner(socket, false);
      socket.emit("message-status", { id, status: "failed" });
      socket.emit("partner-left");
      socket.emit("status", "Stranger disconnected. Find someone new.");
      return;
    }

    partner.emit("chat-message", {
      id,
      text,
      senderName: socket.data.displayName,
      senderId: socket.id,
      senderUserId: socket.data.userId || ""
    });

    socket.emit("message-status", { id, status: "sent" });
  });

  // Send an image in the current random chat.
  socket.on("chat-image", (message, callback) => {
    const id = String(message?.id || "").slice(0, 100);
    const image = message?.image;

    if (
      !id ||
      typeof image !== "string" ||
      !/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(image)
    ) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "Invalid image." });
      }
      return;
    }

    if (Buffer.byteLength(image, "utf8") > MAX_IMAGE_SIZE) {
      if (typeof callback === "function") {
        callback({
          ok: false,
          error: "Image is too large. Maximum size is 5 MB."
        });
      }
      return;
    }

    if (socket.data.botMode) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "Images are not available with the bot." });
      }
      return;
    }

    const partnerId = partners.get(socket.id);
    const partner = partnerId
      ? io.sockets.sockets.get(partnerId)
      : null;

    if (!partner || !partner.connected) {
      if (typeof callback === "function") {
        callback({ ok: false, error: "Stranger is disconnected." });
      }
      return;
    }

    partner.emit("chat-image", {
      id,
      image,
      senderName: socket.data.displayName,
      senderId: socket.id,
      senderUserId: socket.data.userId || ""
    });

    if (typeof callback === "function") {
      callback({ ok: true });
    }
  });

  // Saved Chat List direct messages.
  socket.on("direct-message", (message) => {
    sendDirectMessage(socket, message, "text");
  });

  socket.on("direct-image", (message) => {
    sendDirectMessage(socket, message, "image");
  });

  socket.on("message-seen", (messageId) => {
    if (typeof messageId !== "string") return;

    const partnerId = partners.get(socket.id);
    if (!partnerId) return;

    const partner = io.sockets.sockets.get(partnerId);

    if (partner && partner.connected) {
      partner.emit("message-status", {
        id: messageId.slice(0, 100),
        status: "seen"
      });
    }
  });

  socket.on("disconnect-stranger", () => {
    removeFromWaiting(socket.id);
    clearBotTimer(socket.id);
    disconnectPartner(socket);
    endBotChat(socket);
    socket.emit("status", "Disconnected. Press Find Stranger to chat again.");
  });

  socket.on("disconnect", () => {
    removeFromWaiting(socket.id);
    clearBotTimer(socket.id);
    disconnectPartner(socket);
    endBotChat(socket);

    const userId = socket.data.userId;

    if (userId && activeUsers.get(userId) === socket.id) {
      activeUsers.delete(userId);
      broadcastUserStatus(userId, false);
    }

    broadcastOnlineCount();
  });
});

server.listen(PORT, () => {
  console.log(`StrangerWave server running on port ${PORT}`);
});
