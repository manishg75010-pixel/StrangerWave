
const socket = io();

const statusEl = document.getElementById("status");
const messages = document.getElementById("messages");
const input = document.getElementById("messageInput");
const form = document.getElementById("messageForm");
const sendButton = document.getElementById("sendButton");
const findButton = document.getElementById("findButton");
const termsCheckbox = document.getElementById("termsCheckbox");
const nextButton = document.getElementById("nextButton");
const disconnectButton = document.getElementById("disconnectButton");
const languageButton = document.getElementById("languageButton");
const languageMenu = document.getElementById("languageMenu");
const languageSelect = document.getElementById("languageSelect");

const onlineCountEl = document.getElementById("onlineCount");
const displayNameInput = document.getElementById("displayName");
const saveNameButton = document.getElementById("saveNameButton");
const nameStatusEl = document.getElementById("nameStatus");

let connectedToStranger = false;
let currentPartnerName = "";
let currentPartnerUserId = "";
let directChatMode = false;
let isSearching = false;

const messageElements = new Map();
const seenMessages = new Set();

const MAX_CHAT_CONTACTS = 100;

function activeContactCount() {
  return chatContacts.filter(item => !item.removed).length;
}

function syncFindButtonState() {
  const full = activeContactCount() >= MAX_CHAT_CONTACTS;

  // The random-match controls remain available while a saved Direct Chat is open.
  // Find/Next leave Direct Chat and start a fresh random search.
  findButton.disabled =
    !termsCheckbox.checked ||
    full ||
    connectedToStranger ||
    isSearching;

  nextButton.disabled =
    full ||
    isSearching ||
    (!connectedToStranger && !directChatMode);

  disconnectButton.disabled =
    isSearching ||
    (!connectedToStranger && !directChatMode);

  if (isSearching) {
    findButton.textContent = "Searching…";
  } else if (connectedToStranger) {
    findButton.textContent = "✓ Connected";
  } else if (full) {
    findButton.textContent = "Chat List Full (100/100)";
  } else {
    findButton.textContent = "✦ Find Stranger";
  }
}

findButton.disabled = !termsCheckbox.checked;

termsCheckbox.addEventListener("change", () => {
  syncFindButtonState();
});

// --------------------------------------------------
// USER ID
// --------------------------------------------------

function createUserId() {
  if (crypto.randomUUID) return crypto.randomUUID();

  return "user-" + Date.now() + "-" +
    Math.random().toString(36).slice(2);
}

let myUserId = localStorage.getItem("strangerwave_user_id");

if (!myUserId) {
  myUserId = createUserId();
  localStorage.setItem("strangerwave_user_id", myUserId);
}

// --------------------------------------------------
// INDEXED DB - CHAT HISTORY
// --------------------------------------------------

let chatDB = null;
const chatHistoryVersions = new Map();
let currentPartnerHistoryReady = Promise.resolve();

function getChatHistoryVersion(partnerId) {
  return chatHistoryVersions.get(partnerId) || 0;
}

function invalidateChatHistory(partnerId) {
  if (!partnerId) return;
  chatHistoryVersions.set(partnerId, getChatHistoryVersion(partnerId) + 1);
}

function openChatDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("StrangerWaveChats", 1);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains("messages")) {
        db.createObjectStore("messages", {
          keyPath: "key"
        });
      }
    };

    request.onsuccess = () => {
      chatDB = request.result;
      resolve(chatDB);
    };

    request.onerror = () => reject(request.error);
  });
}

function saveChatMessage(partnerId, message) {
  if (!chatDB || !partnerId) return;

  return new Promise((resolve) => {
    try {
      const transaction = chatDB.transaction(
        "messages",
        "readwrite"
      );

      transaction.objectStore("messages").put({
        ...message,
        partnerId,
        key: `${partnerId}_${message.id}`
      });

      transaction.oncomplete = resolve;
      transaction.onerror = resolve;
    } catch (error) {
      console.error("Chat save error:", error);
      resolve();
    }
  });
}

function getChatMessages(partnerId) {
  return new Promise((resolve) => {
    if (!chatDB || !partnerId) {
      resolve([]);
      return;
    }

    try {
      const transaction = chatDB.transaction(
        "messages",
        "readonly"
      );

      const store = transaction.objectStore("messages");
      const request = store.getAll();

      request.onsuccess = () => {
        const result = request.result
          .filter(item => item.partnerId === partnerId)
          .sort((a, b) => a.time - b.time);

        resolve(result);
      };

      request.onerror = () => resolve([]);
    } catch (error) {
      resolve([]);
    }
  });
}

function deleteChatMessages(partnerId) {
  if (!chatDB || !partnerId) return Promise.resolve();

  return new Promise((resolve) => {
    try {
      const transaction = chatDB.transaction("messages", "readwrite");
      const store = transaction.objectStore("messages");
      const request = store.getAll();

      request.onsuccess = () => {
        request.result.forEach((item) => {
          if (
            item.partnerId === partnerId ||
            String(item.key || "").startsWith(`${partnerId}_`)
          ) {
            store.delete(item.key);
          }
        });
      };

      transaction.oncomplete = resolve;
      transaction.onerror = resolve;
      transaction.onabort = resolve;
    } catch (error) {
      console.error("Chat history delete error:", error);
      resolve();
    }
  });
}

async function clearChatHistoryForUser(partnerId, notifyServer = true) {
  if (!partnerId) return;

  invalidateChatHistory(partnerId);
  await deleteChatMessages(partnerId);

  if (notifyServer && socket.connected) {
    socket.emit("clear-user-history", partnerId);
  }
}

// --------------------------------------------------
// CHAT LIST
// --------------------------------------------------

let chatContacts = [];

try {
  chatContacts = JSON.parse(
    localStorage.getItem("strangerwave_contacts") || "[]"
  );
} catch {
  chatContacts = [];
}

function saveContacts() {
  localStorage.setItem(
    "strangerwave_contacts",
    JSON.stringify(chatContacts)
  );
}

function addContact(userId, name) {
  if (!userId || userId === myUserId) return false;

  let contact = chatContacts.find(item => item.userId === userId);

  if (!contact) {
    if (activeContactCount() >= MAX_CHAT_CONTACTS) return false;

    contact = {
      userId,
      name: name || "User",
      status: "offline",
      blocked: false,
      removed: false
    };
    chatContacts.push(contact);
  } else {
    if (contact.removed && activeContactCount() >= MAX_CHAT_CONTACTS) return false;
    contact.removed = false;
    contact.name = name || contact.name;
  }

  saveContacts();
  renderChatList();
  syncFindButtonState();
  return true;
}

function syncBlockedUsersWithServer() {
  if (!socket.connected) return;
  const blockedIds = chatContacts
    .filter(item => item.blocked)
    .map(item => item.userId)
    .slice(0, MAX_CHAT_CONTACTS);
  socket.emit("set-blocked-users", blockedIds);
}

function renderChatList() {
  const list = document.getElementById("swContactList");
  if (!list) return;

  list.innerHTML = "";

  // Keep the original Chat List unchanged, but display Online users first.
  // Users with the same status keep their existing relative order.
  const visibleContacts = chatContacts
    .filter(item => !item.removed)
    .sort((a, b) => Number(b.status === "online") - Number(a.status === "online"));

  if (!visibleContacts.length) {
    const empty = document.createElement("p");
    empty.textContent = "Your Chat List is empty.";
    list.appendChild(empty);
    return;
  }

  visibleContacts.forEach((contact, index) => {
    const row = document.createElement("div");
    row.className = "sw-contact-row";

    const openButton = document.createElement("button");
    openButton.type = "button";
    openButton.className = "sw-contact-open";

    const dot = document.createElement("span");
    dot.className = "sw-status-dot";
    dot.classList.add(
      contact.status === "online" ? "sw-green" : "sw-red"
    );

    const name = document.createElement("span");
    name.textContent = `User ${index + 1}`;

    const statusLabel = document.createElement("span");
    statusLabel.className = "sw-contact-status";
    statusLabel.textContent = contact.status === "online" ? "Online" : "Offline";
    statusLabel.setAttribute("aria-label", statusLabel.textContent);

    openButton.append(dot, name, statusLabel);

    openButton.disabled = contact.blocked;

    openButton.addEventListener("click", () => {
      openDirectChat(contact);
    });

    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.textContent = "Remove";
    removeButton.disabled = Boolean(contact.blocked);

    removeButton.addEventListener("click", async () => {
      contact.removed = true;
      contact.status = "offline";
      saveContacts();

      if (currentPartnerUserId === contact.userId) {
        if (connectedToStranger && !directChatMode) {
          socket.emit("disconnect-stranger");
        }
        resetChat("This contact was removed. Chat history deleted.");
      }

      await clearChatHistoryForUser(contact.userId, true);

      renderChatList();
      syncFindButtonState();
      syncBlockedUsersWithServer();
    });

    const blockButton = document.createElement("button");
    blockButton.type = "button";
    blockButton.textContent = contact.blocked ? "Blocked" : "Block";
    blockButton.disabled = Boolean(contact.blocked);

    blockButton.addEventListener("click", async () => {
      if (contact.blocked) return;

      contact.blocked = true;
      saveContacts();

      // Block does not prevent future random matching with this user.
      if (currentPartnerUserId === contact.userId) {
        if (connectedToStranger && !directChatMode) {
          socket.emit("disconnect-stranger");
        }
        resetChat("This contact is blocked. Chat history deleted.");
      }

      await clearChatHistoryForUser(contact.userId, true);

      renderChatList();
      syncBlockedUsersWithServer();
    });

    row.append(openButton, removeButton, blockButton);
    list.appendChild(row);
  });
}

function createChatListUI() {
  if (document.getElementById("swChatListButton")) return;

  const button = document.createElement("button");
  button.id = "swChatListButton";
  button.type = "button";
  button.textContent = "👥 Chat List";

  const panel = document.createElement("div");
  panel.id = "swChatListPanel";
  panel.className = "sw-chat-list hidden";

  const heading = document.createElement("h3");
  heading.textContent = "Chat List";

  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "✕";
  close.addEventListener("click", () => {
    panel.classList.add("hidden");
  });

  const list = document.createElement("div");
  list.id = "swContactList";

  heading.appendChild(close);
  panel.append(heading, list);

  button.addEventListener("click", () => {
    panel.classList.toggle("hidden");

    const ids = chatContacts
      .filter(item => !item.removed)
      .map(item => item.userId);

    socket.emit("check-user-presence", ids);
  });

  const chatCard = messages.parentElement;
  chatCard.insertBefore(button, messages);
  chatCard.insertBefore(panel, messages);

  renderChatList();
}

// --------------------------------------------------
// IMAGE BUTTON AND VIEWER
// --------------------------------------------------

function createImageUI() {
  if (document.getElementById("swImageButton")) return;

  const imageInput = document.createElement("input");
  imageInput.type = "file";
  imageInput.id = "swImageInput";
  imageInput.accept = "image/jpeg,image/png,image/webp,image/gif";
  imageInput.hidden = true;

  const imageButton = document.createElement("button");
  imageButton.type = "button";
  imageButton.id = "swImageButton";
  imageButton.textContent = "📷";
  imageButton.title = "Send image";
  imageButton.disabled = true;

  imageButton.addEventListener("click", () => {
    imageInput.click();
  });

  imageInput.addEventListener("change", async () => {
    const file = imageInput.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setStatus("Image must be smaller than 5 MB.");
      imageInput.value = "";
      return;
    }

    if (!file.type.startsWith("image/")) {
      setStatus("Please select an image.");
      imageInput.value = "";
      return;
    }

    if (!connectedToStranger && !directChatMode) {
      setStatus("Connect to a user before sending an image.");
      imageInput.value = "";
      return;
    }

    const id = createMessageId();
    const partnerId = currentPartnerUserId;
    const historyVersion = getChatHistoryVersion(partnerId);
    const sendingDirect = directChatMode;

    const wrapper = addImageMessage(
      "",
      "mine",
      { id, loading: true }
    );

    try {
      const imageData = await readImageFile(file);

      const finishSending = (result) => {
        const loading = wrapper.querySelector(".sw-image-loading");
        if (loading) loading.remove();

        if (!result?.ok) {
          updateMessageStatus(id, "failed");
          setStatus(result?.error || "Image could not be sent.");
          return;
        }

        const img = wrapper.querySelector("img");
        if (img) img.src = imageData;

        if (
          partnerId &&
          getChatHistoryVersion(partnerId) === historyVersion
        ) {
          saveChatMessage(partnerId, {
            id,
            partnerId,
            type: "image",
            image: imageData,
            kind: "mine",
            time: Date.now()
          });
        }

        updateMessageStatus(id, "sent");
      };

      if (sendingDirect) {
        socket.emit("direct-image", {
          id,
          toUserId: partnerId,
          image: imageData
        });

        pendingDirectImages.set(id, {
          finishSending,
          imageData,
          wrapper
        });
      } else {
        socket.emit("chat-image", {
          id,
          image: imageData
        }, finishSending);
      }
    } catch (error) {
      wrapper.querySelector(".sw-image-loading")?.remove();
      updateMessageStatus(id, "failed");
      setStatus("Could not read this image.");
    }

    imageInput.value = "";
  });

  const composer = form.querySelector("button[type='submit']");

  if (composer) {
    composer.before(imageButton);
  } else {
    form.appendChild(imageButton);
  }

  form.appendChild(imageInput);
}

const pendingDirectImages = new Map();

function readImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;

    reader.readAsDataURL(file);
  });
}

function addImageMessage(image, kind, options = {}) {
  const welcome = messages.querySelector(".welcome");
  if (welcome) welcome.remove();

  const wrapper = document.createElement("div");
  wrapper.className = `message ${kind}`;

  if (options.id) wrapper.dataset.messageId = options.id;

  if (options.senderName && kind === "theirs") {
    const name = document.createElement("div");
    name.className = "message-sender";
    name.textContent = options.senderName;
    wrapper.appendChild(name);
  }

  const img = document.createElement("img");
  img.className = "sw-chat-image";
  img.alt = "Shared image";
  img.src = image || "";
  img.loading = "lazy";

  img.addEventListener("click", () => {
    openImageViewer(img.src);
  });

  wrapper.appendChild(img);

  if (options.loading) {
    const loading = document.createElement("div");
    loading.className = "sw-image-loading";
    loading.textContent = "Sending image…";
    wrapper.appendChild(loading);
  }

  if (kind === "mine" && options.id) {
    const receipt = document.createElement("div");
    receipt.className = "message-receipt";
    receipt.textContent = "Sending…";
    receipt.dataset.receiptId = options.id;
    wrapper.appendChild(receipt);
  }

  messages.appendChild(wrapper);
  messages.scrollTop = messages.scrollHeight;

  if (options.id) messageElements.set(options.id, wrapper);

  return wrapper;
}

function openImageViewer(src) {
  if (!src) return;

  let viewer = document.getElementById("swImageViewer");

  if (!viewer) {
    viewer = document.createElement("div");
    viewer.id = "swImageViewer";
    viewer.className = "sw-image-viewer";

    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "✕";

    const image = document.createElement("img");
    image.alt = "Full size image";

    viewer.append(close, image);
    document.body.appendChild(viewer);

    close.addEventListener("click", () => {
      viewer.classList.remove("sw-viewer-open");
    });

    viewer.addEventListener("click", event => {
      if (event.target === viewer) {
        viewer.classList.remove("sw-viewer-open");
      }
    });
  }

  viewer.querySelector("img").src = src;
  viewer.classList.add("sw-viewer-open");
}

// --------------------------------------------------
// MESSAGE DISPLAY
// --------------------------------------------------

function createMessageId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function setStatus(message) {
  statusEl.textContent = message;
}

function addMessage(text, kind, options = {}) {
  const welcome = messages.querySelector(".welcome");
  if (welcome) welcome.remove();

  const wrapper = document.createElement("div");
  wrapper.className = kind === "system"
    ? "system-message"
    : `message ${kind}`;

  if (options.id) wrapper.dataset.messageId = options.id;

  if (options.senderName && kind === "theirs") {
    const name = document.createElement("div");
    name.className = "message-sender";
    name.textContent = options.senderName;
    wrapper.appendChild(name);
  }

  const body = document.createElement("div");
  body.className = "message-text";
  body.textContent = text;
  wrapper.appendChild(body);

  if (kind === "mine" && options.id) {
    const receipt = document.createElement("div");
    receipt.className = "message-receipt";
    receipt.textContent = "Sending…";
    receipt.dataset.receiptId = options.id;
    wrapper.appendChild(receipt);
  }

  messages.appendChild(wrapper);
  messages.scrollTop = messages.scrollHeight;

  if (options.id) messageElements.set(options.id, wrapper);

  return wrapper;
}

function updateMessageStatus(id, status) {
  const wrapper = messageElements.get(id);
  if (!wrapper) return;

  const receipt = wrapper.querySelector(".message-receipt");
  if (!receipt) return;

  const labels = {
    sent: "Sent ✓",
    seen: "Seen ✓✓",
    failed: "Not sent"
  };

  receipt.textContent = labels[status] || "Sending…";
  receipt.classList.toggle("is-seen", status === "seen");
  receipt.classList.toggle("is-failed", status === "failed");
}

async function showSavedMessages(partnerId) {
  messages.innerHTML = "";
  messageElements.clear();

  const history = await getChatMessages(partnerId);

  history.forEach(item => {
    if (item.type === "image") {
      addImageMessage(item.image, item.kind, {
        id: item.id,
        senderName: item.senderName
      });
    } else {
      addMessage(item.text, item.kind, {
        id: item.id,
        senderName: item.senderName
      });
    }
  });

  if (!history.length) {
    addMessage("No previous messages.", "system");
  }
}

// --------------------------------------------------
// DIRECT CHAT
// --------------------------------------------------

async function openDirectChat(contact) {
  if (contact.blocked || contact.removed) return;

  directChatMode = true;
  connectedToStranger = false;
  currentPartnerUserId = contact.userId;
  currentPartnerName = contact.name;

  input.disabled = false;
  sendButton.disabled = false;
  input.placeholder = `Message ${contact.name}…`;
  document.getElementById("swImageButton").disabled = false;
  syncFindButtonState();

  setStatus(`Chatting with ${contact.name}`);

  document.getElementById("swChatListPanel")?.classList.add("hidden");

  await showSavedMessages(contact.userId);
  input.focus();
}

function resetChat(message) {
  isSearching = false;
  connectedToStranger = false;
  directChatMode = false;
  currentPartnerName = "";
  currentPartnerUserId = "";

  messages.innerHTML = "";
  messageElements.clear();

  input.disabled = true;
  sendButton.disabled = true;
  input.placeholder = "Find a stranger first…";
  nextButton.disabled = true;
  disconnectButton.disabled = true;
  findButton.textContent = "✦ Find Stranger";
  syncFindButtonState();

  const imageButton = document.getElementById("swImageButton");
  if (imageButton) imageButton.disabled = true;

  if (message) addMessage(message, "system");
}

function getProfileOptions() {
  return {
    ageRange: document.getElementById("ageRange").value,
    gender: document.getElementById("gender").value
  };
}

// --------------------------------------------------
// BUTTON EVENTS
// --------------------------------------------------

findButton.addEventListener("click", () => {
  if (isSearching || connectedToStranger) return;

  if (activeContactCount() >= MAX_CHAT_CONTACTS) {
    setStatus("Your Chat List is full (100/100). Remove a contact to find another stranger.");
    syncFindButtonState();
    return;
  }

  if (!termsCheckbox.checked) {
    setStatus("Please accept the Terms & Conditions first.");
    termsCheckbox.focus();
    return;
  }

  isSearching = true;
  directChatMode = false;
  connectedToStranger = false;
  currentPartnerUserId = "";
  input.disabled = true;
  sendButton.disabled = true;
  nextButton.disabled = true;
  disconnectButton.disabled = true;
  document.getElementById("swImageButton").disabled = true;

  messages.innerHTML = "";
  messageElements.clear();
  seenMessages.clear();

  syncFindButtonState();
  setStatus("Searching for a stranger…");

  socket.emit("find-stranger", getProfileOptions());
});

nextButton.addEventListener("click", () => {
  if (isSearching || (!connectedToStranger && !directChatMode)) return;

  if (activeContactCount() >= MAX_CHAT_CONTACTS) {
    setStatus("Your Chat List is full (100/100). Remove a contact before finding another stranger.");
    syncFindButtonState();
    return;
  }

  isSearching = true;
  directChatMode = false;
  currentPartnerUserId = "";

  messages.innerHTML = "";
  messageElements.clear();
  seenMessages.clear();

  connectedToStranger = false;
  input.disabled = true;
  sendButton.disabled = true;
  nextButton.disabled = true;
  disconnectButton.disabled = true;

  document.getElementById("swImageButton").disabled = true;

  syncFindButtonState();
  setStatus("Finding someone new…");
  socket.emit("next-stranger", getProfileOptions());
});

disconnectButton.addEventListener("click", () => {
  // Also close the visible saved Direct Chat. The server event safely clears
  // any random-chat pairing that may still be active behind the Direct Chat.
  socket.emit("disconnect-stranger");
  resetChat("You disconnected.");
  setStatus("Disconnected");
});

// --------------------------------------------------
// TEXT MESSAGES
// --------------------------------------------------

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const text = input.value.trim();

  if (!text || (!connectedToStranger && !directChatMode)) return;

  const id = createMessageId();
  const partnerId = currentPartnerUserId;
  const historyVersion = getChatHistoryVersion(partnerId);
  const sendingDirect = directChatMode;

  addMessage(text, "mine", { id });

  if (sendingDirect) {
    const contact = chatContacts.find(
      item => item.userId === partnerId
    );

    if (!contact || contact.blocked || contact.removed) {
      updateMessageStatus(id, "failed");
      return;
    }

    if (getChatHistoryVersion(partnerId) !== historyVersion) {
      updateMessageStatus(id, "failed");
      return;
    }

    await saveChatMessage(partnerId, {
      id,
      partnerId,
      text,
      type: "text",
      kind: "mine",
      time: Date.now()
    });

    if (getChatHistoryVersion(partnerId) !== historyVersion) {
      updateMessageStatus(id, "failed");
      return;
    }

    socket.emit("direct-message", {
      id,
      toUserId: partnerId,
      text
    });
  } else {
    if (
      partnerId &&
      getChatHistoryVersion(partnerId) === historyVersion
    ) {
      saveChatMessage(partnerId, {
        id,
        partnerId,
        text,
        type: "text",
        kind: "mine",
        time: Date.now()
      });
    }

    socket.emit("chat-message", { id, text });
  }

  input.value = "";
  input.focus();
});

// --------------------------------------------------
// NAME
// --------------------------------------------------

saveNameButton?.addEventListener("click", () => {
  const name = displayNameInput.value.trim();

  if (!name) {
    nameStatusEl.textContent = "Please enter a name.";
    return;
  }

  socket.emit("set-name", name, (result) => {
    if (result?.ok) {
      displayNameInput.value = result.name;
      nameStatusEl.textContent =
        `Your name is saved as ${result.name}.`;
    } else {
      nameStatusEl.textContent =
        result?.error || "Could not save your name.";
    }
  });
});

// --------------------------------------------------
// SOCKET EVENTS
// --------------------------------------------------

socket.on("connect", () => {
  socket.emit("register-user", myUserId);
  syncBlockedUsersWithServer();
});

socket.on("user-registration", (result) => {
  if (result?.ok) {
    syncBlockedUsersWithServer();
    socket.emit(
      "check-user-presence",
      chatContacts
        .filter(item => !item.removed)
        .map(item => item.userId)
    );
  }
});

socket.on("your-name", (name) => {
  if (displayNameInput && !displayNameInput.value) {
    displayNameInput.value = name;
  }
});

socket.on("online-count", (count) => {
  if (onlineCountEl) {
    onlineCountEl.textContent = `Online: ${count}`;
  }
});

socket.on("status", (message) => {
  const statusMessage = String(message || "");
  setStatus(statusMessage);

  if (statusMessage.startsWith("Searching")) {
    isSearching = true;
  }

  syncFindButtonState();
});

socket.on("matched", async (data) => {
  isSearching = false;
  directChatMode = false;
  connectedToStranger = true;

  currentPartnerName = data?.partnerName || "";
  currentPartnerUserId = data?.partnerUserId || "";

  const matchedPartnerId = currentPartnerUserId;

  if (matchedPartnerId) {
    currentPartnerHistoryReady = clearChatHistoryForUser(
      matchedPartnerId,
      false
    );
    await currentPartnerHistoryReady;
    addContact(matchedPartnerId, currentPartnerName);
  } else {
    currentPartnerHistoryReady = Promise.resolve();
  }

  if (currentPartnerUserId !== matchedPartnerId || !connectedToStranger) {
    return;
  }

  input.disabled = false;
  sendButton.disabled = false;
  input.placeholder = "Type a message…";
  nextButton.disabled = activeContactCount() >= MAX_CHAT_CONTACTS;
  disconnectButton.disabled = false;
  findButton.disabled = true;
  findButton.textContent = "✓ Connected";
  syncFindButtonState();

  document.getElementById("swImageButton").disabled = false;

  addMessage(
    currentPartnerName
      ? `You're connected to ${currentPartnerName}. Say hello!`
      : "You're connected. Say hello!",
    "system"
  );

  input.focus();
});

// Random chat text received.
socket.on("chat-message", async (message) => {
  if (typeof message === "string") {
    addMessage(message, "theirs");
    return;
  }

  if (!message || typeof message.text !== "string") return;

  await currentPartnerHistoryReady;

  if (
    message.senderUserId &&
    currentPartnerUserId &&
    message.senderUserId !== currentPartnerUserId
  ) {
    return;
  }

  addMessage(message.text, "theirs", {
    id: message.id,
    senderName: message.senderName
  });

  if (
    currentPartnerUserId &&
    message.senderUserId === currentPartnerUserId &&
    message.id
  ) {
    const partnerId = currentPartnerUserId;
    const historyVersion = getChatHistoryVersion(partnerId);

    if (getChatHistoryVersion(partnerId) === historyVersion) {
      await saveChatMessage(partnerId, {
        id: message.id,
        partnerId,
        text: message.text,
        type: "text",
        kind: "theirs",
        senderName: message.senderName || "",
        time: Date.now()
      });
    }
  }

  if (message.senderId && message.id &&
      !seenMessages.has(message.id)) {
    seenMessages.add(message.id);
    socket.emit("message-seen", message.id);
  }
});

// Random chat image received.
socket.on("chat-image", async (message) => {
  if (!message || !message.image) return;

  await currentPartnerHistoryReady;

  if (
    message.senderUserId &&
    currentPartnerUserId &&
    message.senderUserId !== currentPartnerUserId
  ) {
    return;
  }

  addImageMessage(message.image, "theirs", {
    id: message.id,
    senderName: message.senderName
  });

  if (
    currentPartnerUserId &&
    message.senderUserId === currentPartnerUserId &&
    message.id
  ) {
    const partnerId = currentPartnerUserId;
    const historyVersion = getChatHistoryVersion(partnerId);

    if (getChatHistoryVersion(partnerId) === historyVersion) {
      await saveChatMessage(partnerId, {
        id: message.id,
        partnerId,
        type: "image",
        image: message.image,
        kind: "theirs",
        senderName: message.senderName || "",
        time: Date.now()
      });
    }
  }
});

socket.on("message-status", (data) => {
  if (!data || !data.id || !data.status) return;
  updateMessageStatus(data.id, data.status);
});

// Direct chat text or image received.
socket.on("direct-chat-message", async (message) => {
  if (!message || !message.senderUserId) return;

  const senderId = message.senderUserId;
  const contact = chatContacts.find(
    item => item.userId === senderId
  );

  if (contact?.blocked || contact?.removed) return;

  if (!addContact(senderId, message.senderName || "User")) return;

  if (message.type === "image" && message.image) {
    await saveChatMessage(senderId, {
      id: message.id,
      partnerId: senderId,
      type: "image",
      image: message.image,
      kind: "theirs",
      senderName: message.senderName || "",
      time: Date.now()
    });

    if (directChatMode && currentPartnerUserId === senderId) {
      addImageMessage(message.image, "theirs", {
        id: message.id,
        senderName: message.senderName
      });
    }
  } else if (typeof message.text === "string") {
    await saveChatMessage(senderId, {
      id: message.id,
      partnerId: senderId,
      text: message.text,
      type: "text",
      kind: "theirs",
      senderName: message.senderName || "",
      time: Date.now()
    });

    if (directChatMode && currentPartnerUserId === senderId) {
      addMessage(message.text, "theirs", {
        id: message.id,
        senderName: message.senderName
      });
    }
  }
});

socket.on("direct-message-status", (data) => {
  if (!data?.id) return;

  const pending = pendingDirectImages.get(data.id);

  if (pending) {
    pending.finishSending({
      ok: data.status === "sent",
      error: data.error
    });

    pendingDirectImages.delete(data.id);
  } else {
    updateMessageStatus(data.id, data.status);
  }
});

// Another user removed or blocked this account: clear this user's local history too.
socket.on("clear-chat-history", async (data) => {
  const partnerId = data?.partnerUserId;
  if (!partnerId) return;

  await clearChatHistoryForUser(partnerId, false);

  if (currentPartnerUserId === partnerId) {
    resetChat("This chat was removed by the other user. History deleted.");
  }
});

// Presence status.
socket.on("user-presence", (data) => {
  if (!data?.userId) return;

  const contact = chatContacts.find(
    item => item.userId === data.userId
  );

  if (contact) {
    contact.status = data.online ? "online" : "offline";
    saveContacts();
    renderChatList();
  }
});

socket.on("user-presence-list", (result) => {
  if (!result) return;

  chatContacts.forEach(contact => {
    if (Object.hasOwn(result, contact.userId)) {
      contact.status = result[contact.userId]
        ? "online"
        : "offline";
    }
  });

  saveContacts();
  renderChatList();
  syncFindButtonState();
});

socket.on("partner-left", () => {
  resetChat(
    "The stranger disconnected. Press Find Stranger to meet someone else."
  );
  setStatus("Stranger disconnected");
});

socket.on("session-replaced", () => {
  isSearching = false;
  syncFindButtonState();
  setStatus("Your account is active in another browser session.");
});

socket.on("disconnect", () => {
  if (isSearching) {
    isSearching = false;
    syncFindButtonState();
  }
});

socket.on("connect_error", () => {
  isSearching = false;
  syncFindButtonState();
  setStatus("Can't connect to the server. Please refresh the page.");
});

// --------------------------------------------------
// LANGUAGE MENU
// --------------------------------------------------

languageButton.addEventListener("click", () => {
  const hidden = languageMenu.classList.toggle("hidden");
  languageButton.setAttribute("aria-expanded", String(!hidden));
});

document.addEventListener("click", (event) => {
  if (!event.target.closest(".language-wrap")) {
    languageMenu.classList.add("hidden");
    languageButton.setAttribute("aria-expanded", "false");
  }
});

languageSelect.addEventListener("change", () => {
  languageButton.textContent = `↗ ${languageSelect.value}`;
});

// --------------------------------------------------
// START
// --------------------------------------------------

async function startStrangerWave() {
  try {
    await openChatDB();
  } catch (error) {
    console.error("IndexedDB unavailable:", error);
    setStatus("Chat history storage is unavailable in this browser.");
  }

  createChatListUI();
  createImageUI();
  syncFindButtonState();
  syncBlockedUsersWithServer();

  if (!connectedToStranger && !directChatMode) {
    document.getElementById("swImageButton").disabled = true;
  }
}

startStrangerWave();
