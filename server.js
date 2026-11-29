require("dotenv").config();
const express = require("express");
const { Redis } = require("@upstash/redis");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOM_TTL_SECONDS = 3600; // Auto-delete inactive rooms after 1 hour

app.use(express.json());

// Log incoming requests to make local & Vercel debugging easy
app.use((req, res, next) => {
  console.log(`➡️ ${req.method} ${req.url}`);
  next();
});

// Works with both Upstash Console (.env) and Vercel Marketplace env names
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

// Backup questions used automatically if The Trivia API v2 is unreachable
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

// Redis room key helpers
const roomKey = (code) => `room:${code.toUpperCase()}`;

async function getRoom(code) {
  return await redis.get(roomKey(code));
}

async function saveRoom(room) {
  await redis.set(roomKey(room.roomCode), room, { ex: ROOM_TTL_SECONDS });
}

// Generate a unique 4-character uppercase room code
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

// Fisher-Yates shuffle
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

function toPublicPlayers(players) {
  return (players || []).map(({ username, score }) => ({ username, score }));
}

// Fetch live questions from The Trivia API v2 (with 5s timeout + fallback)
async function fetchLiveQuestions(amount = 10) {
  try {
    const response = await fetch(
      `https://the-trivia-api.com/v2/questions?limit=${amount}`,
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
      currentQuestionIndex: 0,
      players: [{ username, score: 0, answeredIds: [] }],
      questions: [],
    };

    await saveRoom(room);
    console.log(`🏠 Room ${roomCode} created by ${username}`);

    res.status(201).json({
      roomCode,
      hostName: username,
      players: toPublicPlayers(room.players),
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

    room.players.push({ username, score: 0, answeredIds: [] });
    await saveRoom(room);
    console.log(`👤 ${username} joined room ${roomCode}`);

    res.json({
      roomCode: room.roomCode,
      players: toPublicPlayers(room.players),
    });
  } catch (error) {
    console.error("Join room error:", error);
    res.status(500).json({ error: "Failed to join room" });
  }
});

// 3. GET ROOM STATUS (supports both /rooms/:roomCode and /rooms/:roomCode/status)
const handleGetRoomStatus = async (req, res) => {
  try {
    const roomCode = req.params.roomCode.toUpperCase();
    const room = await getRoom(roomCode);

    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }

    const currentIndex = room.currentQuestionIndex ?? 0;
    const currentQ = room.questions[currentIndex];
    const answeredCount = currentQ
      ? room.players.filter((p) => p.answeredIds.includes(currentQ.id)).length
      : 0;

    res.json({
      status: room.status,
      currentQuestionIndex: currentIndex,
      answeredCount,
      totalPlayers: room.players.length,
      players: toPublicPlayers(room.players),
      questions: toPublicQuestions(room.questions),
    });
  } catch (error) {
    console.error("Room status error:", error);
    res.status(500).json({ error: "Failed to fetch room status" });
  }
};

app.get("/rooms/:roomCode", handleGetRoomStatus);
app.get("/rooms/:roomCode/status", handleGetRoomStatus);

// 4. START GAME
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

    console.log(`🌐 Fetching live questions for room ${roomCode}...`);
    room.questions = await fetchLiveQuestions(10);
    room.currentQuestionIndex = 0;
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

// 5. SUBMIT ANSWER (only advances question when ALL players have answered)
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

    const isCorrect = selectedIndex === question.correctIndex;

    if (!player.answeredIds.includes(questionId)) {
      player.answeredIds.push(questionId);
      if (isCorrect) {
        player.score += 10;
      }

      if (room.currentQuestionIndex === undefined) {
        room.currentQuestionIndex = 0;
      }

      while (
        room.currentQuestionIndex < room.questions.length &&
        room.players.every((p) =>
          p.answeredIds.includes(room.questions[room.currentQuestionIndex].id)
        )
      ) {
        room.currentQuestionIndex += 1;
      }

      if (room.currentQuestionIndex >= room.questions.length) {
        room.status = "FINISHED";
      }

      await saveRoom(room);
    }

    res.json({
      isCorrect,
      correctIndex: question.correctIndex,
      newScore: player.score,
      currentQuestionIndex: room.currentQuestionIndex ?? 0,
      status: room.status,
    });
  } catch (error) {
    console.error("Submit answer error:", error);
    res.status(500).json({ error: "Failed to submit answer" });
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

    const sortedPlayers = [...room.players]
      .sort((a, b) => b.score - a.score)
      .map(({ username, score }) => ({ username, score }));

    res.json({
      players: sortedPlayers,
    });
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Failed to fetch leaderboard" });
  }
});

// Fallback Express error handler
app.use((err, req, res, next) => {
  console.error("Unhandled Express error:", err);
  res.status(500).json({ error: "Internal server error" });
});

// Run listener locally on your PC; Vercel handles the export automatically
if (!process.env.VERCEL) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Trivify server running locally on http://0.0.0.0:${PORT}`);
  });
}

module.exports = app;