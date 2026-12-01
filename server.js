require("dotenv").config();
const express = require("express");
const { Redis } = require("@upstash/redis");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOM_TTL_SECONDS = 3600; // Auto-delete inactive rooms after 1 hour

app.use(express.json());

app.use((req, res, next) => {
  console.log(`➡️ ${req.method} ${req.url}`);
  next();
});

const redisUrl =
  process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const redisToken =
  process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

if (!redisUrl || !redisToken) {
  console.error(
    "❌ Missing Redis env vars! Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
  );
}

const redis = new Redis({
  url: redisUrl,
  token: redisToken,
});

const FALLBACK_QUESTIONS = [
  {
    id: 1,
    text: "Which language is officially preferred for modern Android development?",
    options: ["Kotlin", "Ruby", "Swift", "PHP"],
    correctIndex: 0,
  },
  {
    id: 2,
    text: "Which HTTP status code means 'Not Found'?",
    options: ["200", "401", "404", "500"],
    correctIndex: 2,
  },
  {
    id: 3,
    text: "What does SQL stand for?",
    options: [
      "Structured Query Language",
      "Simple Queue Logic",
      "System Query Layer",
      "Standard Quality Language",
    ],
    correctIndex: 0,
  },
  {
    id: 4,
    text: "Which planet is known as the Red Planet?",
    options: ["Venus", "Mars", "Jupiter", "Saturn"],
    correctIndex: 1,
  },
  {
    id: 5,
    text: "Which data structure operates on a LIFO (Last In, First Out) principle?",
    options: ["Queue", "Linked List", "Stack", "Hash Map"],
    correctIndex: 2,
  },
];

// Atomic Redis key helpers
const roomKey = (code) => `room:${code.toUpperCase()}`;
const scoresKey = (code) => `room:${code.toUpperCase()}:scores`;
const completedKey = (code) => `room:${code.toUpperCase()}:completed`;
const questionAnsweredKey = (code, qId) =>
  `room:${code.toUpperCase()}:q:${qId}:answered`;
const chatKey = (code) => `room:${code.toUpperCase()}:chat`;

async function getRoom(code) {
  return await redis.get(roomKey(code));
}

async function saveRoom(room) {
  await redis.set(roomKey(room.roomCode), room, { ex: ROOM_TTL_SECONDS });
}

async function getPlayersWithScores(room) {
  const scoresMap = (await redis.hgetall(scoresKey(room.roomCode))) || {};
  return (room.players || []).map(({ username }) => ({
    username,
    score: Number(scoresMap[username.toLowerCase()] ?? 0),
  }));
}

async function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  let exists = 1;

  while (exists) {
    code = "";
    for (let i = 0; i < 4; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    exists = await redis.exists(roomKey(code));
  }
  return code;
}

function shuffleArray(array) {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function toPublicQuestions(questions) {
  return (questions || []).map(({ id, text, options }) => ({
    id,
    text,
    options,
  }));
}

async function fetchLiveQuestions(amount = 10) {
  try {
    const response = await fetch(
      `https://the-trivia-api.com/v2/questions?limit=${amount}&difficulties=easy`,
      { signal: AbortSignal.timeout(5000) }
    );

    if (!response.ok) {
      throw new Error(`Trivia API responded with status ${response.status}`);
    }

    const rawQuestions = await response.json();

    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
      throw new Error("Trivia API returned an empty list");
    }

    return rawQuestions.map((q, index) => {
      const options = shuffleArray([q.correctAnswer, ...q.incorrectAnswers]);
      const correctIndex = options.indexOf(q.correctAnswer);

      return {
        id: index + 1,
        text: q.question.text,
        options,
        correctIndex,
      };
    });
  } catch (error) {
    console.error("⚠️ Trivia API failed, using fallback:", error.message);
    return FALLBACK_QUESTIONS;
  }
}

// 0. HEALTH CHECK
app.get("/", async (req, res) => {
  try {
    const pong = await redis.ping();
    res.json({ status: "Trivify server is live! 🚀", redis: pong });
  } catch (error) {
    res.status(500).json({
      status: "Server running, but Redis failed ❌",
      error: error.message,
    });
  }
});

// 1. CREATE ROOM
app.post("/rooms", async (req, res) => {
  try {
    const username = req.body.username?.trim();
    if (!username) {
      return res.status(400).json({ error: "Username is required" });
    }

    const roomCode = await generateRoomCode();
    const room = {
      roomCode,
      hostName: username,
      status: "WAITING",
      players: [{ username }],
      questions: [],
    };

    await saveRoom(room);
    await redis.hset(scoresKey(roomCode), { [username.toLowerCase()]: 0 });
    await redis.expire(scoresKey(roomCode), ROOM_TTL_SECONDS);

    console.log(`🏠 Room ${roomCode} created by ${username}`);

    res.status(201).json({
      roomCode,
      hostName: username,
      players: [{ username, score: 0 }],
    });
  } catch (error) {
    console.error("Create room error:", error);
    res.status(500).json({ error: "Failed to create room" });
  }
});

// 2. JOIN ROOM
app.post("/rooms/:roomCode/join", async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const username = req.body.username?.trim();
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }
    if (!username) {
      return res.status(400).json({ error: "Username is required" });
    }
    if (room.status !== "WAITING") {
      return res.status(400).json({ error: "Game has already started" });
    }

    const nameTaken = room.players.some(
      (p) => p.username.toLowerCase() === username.toLowerCase()
    );
    if (nameTaken) {
      return res
        .status(409)
        .json({ error: "Username already taken in this room" });
    }

    room.players.push({ username });
    await saveRoom(room);
    await redis.hset(scoresKey(roomCode), { [username.toLowerCase()]: 0 });
    await redis.expire(scoresKey(roomCode), ROOM_TTL_SECONDS);

    console.log(`👤 ${username} joined room ${roomCode}`);

    res.json({
      roomCode: room.roomCode,
      players: await getPlayersWithScores(room),
    });
  } catch (error) {
    console.error("Join room error:", error);
    res.status(500).json({ error: "Failed to join room" });
  }
});

// 3. GET ROOM STATUS (reads atomic progress + chat messages)
const handleGetRoomStatus = async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    const completedCount =
      room.status === "WAITING" ? 0 : await redis.scard(completedKey(roomCode));

    const isFinished =
      room.status !== "WAITING" &&
      room.questions.length > 0 &&
      completedCount >= room.questions.length;

    const status = isFinished ? "FINISHED" : room.status;
    const currentQ = room.questions[completedCount];
    const answeredCount = currentQ
      ? await redis.scard(questionAnsweredKey(roomCode, currentQ.id))
      : 0;

    const messages = (await redis.lrange(chatKey(roomCode), 0, -1)) || [];

    res.json({
      status,
      currentQuestionIndex: completedCount,
      answeredCount,
      totalPlayers: room.players.length,
      players: await getPlayersWithScores(room),
      questions: toPublicQuestions(room.questions),
      messages,
    });
  } catch (error) {
    console.error("Room status error:", error);
    res.status(500).json({ error: "Failed to fetch room status" });
  }
};

app.get("/rooms/:roomCode", handleGetRoomStatus);
app.get("/rooms/:roomCode/status", handleGetRoomStatus);

// 4. START GAME (supports rematches in the same room!)
app.post("/rooms/:roomCode/start", async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const username = req.body.username?.trim();
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }
    if (room.hostName.toLowerCase() !== username?.toLowerCase()) {
      return res.status(403).json({ error: "Only the host can start the game" });
    }

    // 1. Clear old question answers from previous round
    await redis.del(completedKey(roomCode));
    if (room.questions && room.questions.length > 0) {
      const oldAnswerKeys = room.questions.map((q) =>
        questionAnsweredKey(roomCode, q.id)
      );
      await redis.del(...oldAnswerKeys);
    }

    // 2. Reset all players' scores back to 0
    const resetScores = {};
    room.players.forEach((p) => {
      resetScores[p.username.toLowerCase()] = 0;
    });
    if (Object.keys(resetScores).length > 0) {
      await redis.hset(scoresKey(roomCode), resetScores);
      await redis.expire(scoresKey(roomCode), ROOM_TTL_SECONDS);
    }

    // 3. Fetch 10 fresh questions & start!
    console.log(`🌐 Fetching live questions for room ${roomCode}...`);
    room.questions = await fetchLiveQuestions(10);
    room.status = "PLAYING";
    await saveRoom(room);

    console.log(
      `🎮 Game started in room ${roomCode} (${room.questions.length} questions)`
    );
    res.json({
      status: room.status,
      questions: toPublicQuestions(room.questions),
    });
  } catch (error) {
    console.error("Start game error:", error);
    res.status(500).json({ error: "Failed to start game" });
  }
});

// 5. SUBMIT ANSWER (100% atomic)
app.post("/rooms/:roomCode/answer", async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const { username, questionId, selectedIndex } = req.body;
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    const player = room.players.find(
      (p) => p.username.toLowerCase() === username?.toLowerCase()
    );
    if (!player) {
      return res.status(404).json({ error: "Player not found in room" });
    }

    const question = room.questions.find((q) => q.id === questionId);
    if (!question) {
      return res.status(404).json({ error: "Question not found" });
    }

    const playerKey = player.username.toLowerCase();
    const ansKey = questionAnsweredKey(roomCode, questionId);
    const isCorrect = selectedIndex === question.correctIndex;

    const newlyAdded = await redis.sadd(ansKey, playerKey);
    await redis.expire(ansKey, ROOM_TTL_SECONDS);

    let newScore;
    if (newlyAdded === 1 && isCorrect) {
      newScore = await redis.hincrby(scoresKey(roomCode), playerKey, 10);
      await redis.expire(scoresKey(roomCode), ROOM_TTL_SECONDS);
    } else {
      newScore = Number((await redis.hget(scoresKey(roomCode), playerKey)) ?? 0);
    }

    const answeredCount = await redis.scard(ansKey);
    if (answeredCount >= room.players.length) {
      await redis.sadd(completedKey(roomCode), String(questionId));
      await redis.expire(completedKey(roomCode), ROOM_TTL_SECONDS);
    }

    const completedCount = await redis.scard(completedKey(roomCode));
    const status =
      completedCount >= room.questions.length ? "FINISHED" : room.status;

    res.json({
      isCorrect,
      correctIndex: question.correctIndex,
      newScore,
      currentQuestionIndex: completedCount,
      status,
    });
  } catch (error) {
    console.error("Submit answer error:", error);
    res.status(500).json({ error: "Failed to submit answer" });
  }
});

// 5.5 SEND CHAT MESSAGE (Atomic Redis List)
app.post("/rooms/:roomCode/chat", async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const username = req.body.username?.trim();
    const message = req.body.message?.trim();

    if (!username || !message) {
      return res
        .status(400)
        .json({ error: "Username and message are required" });
    }

    const room = await getRoom(roomCode);
    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    const chatMsg = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      username,
      message: message.slice(0, 150),
      timestamp: Date.now(),
    };

    const key = chatKey(roomCode);
    await redis.rpush(key, chatMsg);
    await redis.ltrim(key, -50, -1); // Keep last 50 messages
    await redis.expire(key, ROOM_TTL_SECONDS);

    res.status(201).json(chatMsg);
  } catch (error) {
    console.error("Chat error:", error);
    res.status(500).json({ error: "Failed to send message" });
  }
});

// 6. GET LEADERBOARD
app.get("/rooms/:roomCode/leaderboard", async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    const playersWithScores = await getPlayersWithScores(room);
    const sortedPlayers = [...playersWithScores].sort(
      (a, b) => b.score - a.score
    );

    res.json({
      players: sortedPlayers,
    });
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

app.use((err, req, res, next) => {
  console.error("Unhandled Express error:", err);
  res.status(500).json({ error: "Internal server error" });
});

if (!process.env.VERCEL) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Trivify server running locally on http://0.0.0.0:${PORT}`);
  });
}

module.exports = app;