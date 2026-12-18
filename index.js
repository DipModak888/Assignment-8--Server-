import "dotenv/config";
import express from "express";
import cors from "cors";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

const {
  MONGODB_URI,
  DB_NAME = "sohay",
  CLIENT_URL = "http://localhost:3000",
  BETTER_AUTH_URL = "http://localhost:3000",
  PORT = 8000,
} = process.env;

const EVENT_TYPES = [
  "Cleanup",
  "Plantation",
  "Donation",
  "Food Distribution",
  "Health Camp",
  "Education",
  "Blood Donation",
];

const normalizeOrigin = (url) => String(url || "").trim().replace(/\/+$/, "");
const allowedOrigins = CLIENT_URL.split(",").map(normalizeOrigin).filter(Boolean);
const authBaseUrl = normalizeOrigin(BETTER_AUTH_URL);

const app = express();
app.use(
  cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.includes(normalizeOrigin(origin))) return cb(null, true);
      return cb(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json());

/* ---------- Database (lazy, cached: works on Render and Vercel) ---------- */
const client = new MongoClient(MONGODB_URI);
let dbPromise;
function getDb() {
  if (!dbPromise) {
    dbPromise = client.connect().then(async () => {
      const db = client.db(DB_NAME);
      await db.collection("events").createIndex({ eventDate: 1 });
      await db.collection("events").createIndex({ creatorEmail: 1 });
      await db.collection("joins").createIndex({ eventId: 1, userEmail: 1 }, { unique: true });
      await db.collection("joins").createIndex({ userEmail: 1 });
      return db;
    });
  }
  return dbPromise;
}

/* ---------- Helpers ---------- */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// "Today" in Bangladesh time (UTC+6) as YYYY-MM-DD
const today = () => new Date(Date.now() + 6 * 3600 * 1000).toISOString().slice(0, 10);

const toId = (id) => (ObjectId.isValid(id) ? new ObjectId(id) : null);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isUrl = (v) => {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
};

function validateEvent(body, { currentDate } = {}) {
  const errors = {};
  const data = {
    title: String(body.title ?? "").trim(),
    description: String(body.description ?? "").trim(),
    type: String(body.type ?? "").trim(),
    thumbnail: String(body.thumbnail ?? "").trim(),
    location: String(body.location ?? "").trim(),
    eventDate: String(body.eventDate ?? "").trim(),
  };
  if (data.title.length < 5) errors.title = "Title must be at least 5 characters.";
  if (data.description.length < 20) errors.description = "Description must be at least 20 characters.";
  if (!EVENT_TYPES.includes(data.type)) errors.type = "Choose a valid event type.";
  if (!isUrl(data.thumbnail)) errors.thumbnail = "Enter a valid image URL.";
  if (data.location.length < 3) errors.location = "Enter the event location.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data.eventDate)) errors.eventDate = "Pick a valid date.";
  else if (data.eventDate <= today() && data.eventDate !== currentDate) errors.eventDate = "Event date must be in the future.";
  return { errors, data };
}

/* ---------- JWT (Better Auth JWKS) ---------- */
const JWKS = createRemoteJWKSet(new URL(`${authBaseUrl}/api/auth/jwks`));

async function verifyJWT(req, res, next) {
  try {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
    if (!token) return res.status(401).json({ message: "Sign in to continue.", code: "MISSING_TOKEN" });

    // Verify signature + exp via JWKS without over-constraining issuer/audience
    const { payload } = await jwtVerify(token, JWKS);
    const email = payload.email ?? payload.user?.email;
    if (!email) return res.status(401).json({ message: "Invalid token payload.", code: "INVALID_PAYLOAD" });

    req.user = {
      id: payload.sub ?? payload.user?.id ?? "",
      email,
      name: payload.name ?? payload.user?.name ?? "",
      image: payload.image ?? payload.user?.image ?? "",
    };
    next();
  } catch (err) {
    console.error("JWT verification failed:", err?.code || err?.name, err?.message);
    if (err?.code === "ERR_JWT_EXPIRED") {
      return res.status(401).json({ message: "Your session has expired. Please sign in again.", code: "TOKEN_EXPIRED" });
    }
    return res.status(401).json({ message: "Authentication failed.", code: "JWT_VERIFY_FAILED" });
  }
}

/* ---------- Routes ---------- */
app.get("/", (_req, res) => res.json({ name: "Sohay API", status: "ok" }));

// Public: upcoming events (?limit=6&search=&type=)
app.get(
  "/events",
  wrap(async (req, res) => {
    const db = await getDb();
    const { search = "", type = "" } = req.query;
    const limit = Math.min(Number(req.query.limit) || 0, 100);
    const filter = { eventDate: { $gte: today() } };
    if (type && EVENT_TYPES.includes(type)) filter.type = type;
    if (search) {
      const rx = new RegExp(escapeRegex(String(search).trim()), "i");
      filter.$or = [{ title: rx }, { location: rx }];
    }
    let cursor = db.collection("events").find(filter).sort({ eventDate: 1, createdAt: -1 });
    if (limit) cursor = cursor.limit(limit);
    res.json(await cursor.toArray());
  })
);

// Public: single event
app.get(
  "/events/:id",
  wrap(async (req, res) => {
    const _id = toId(req.params.id);
    if (!_id) return res.status(404).json({ message: "Event not found." });
    const event = await (await getDb()).collection("events").findOne({ _id });
    if (!event) return res.status(404).json({ message: "Event not found." });
    res.json(event);
  })
);

// Private: create
app.post(
  "/events",
  verifyJWT,
  wrap(async (req, res) => {
    const { errors, data } = validateEvent(req.body);
    if (Object.keys(errors).length) return res.status(400).json({ message: "Please fix the highlighted fields.", errors });
    const doc = {
      ...data,
      creatorEmail: req.user.email,
      creatorName: req.user.name,
      joinCount: 0,
      createdAt: new Date().toISOString(),
    };
    const result = await (await getDb()).collection("events").insertOne(doc);
    res.status(201).json({ ...doc, _id: result.insertedId });
  })
);

// Private: events created by me
app.get(
  "/my-events",
  verifyJWT,
  wrap(async (req, res) => {
    const events = await (await getDb())
      .collection("events")
      .find({ creatorEmail: req.user.email })
      .sort({ eventDate: 1 })
      .toArray();
    res.json(events);
  })
);

// Private: update (owner only)
app.patch(
  "/events/:id",
  verifyJWT,
  wrap(async (req, res) => {
    const _id = toId(req.params.id);
    const events = (await getDb()).collection("events");
    const existing = _id && (await events.findOne({ _id }));
    if (!existing) return res.status(404).json({ message: "Event not found." });
    if (existing.creatorEmail !== req.user.email) return res.status(403).json({ message: "You can only edit events you created." });
    const { errors, data } = validateEvent(req.body, { currentDate: existing.eventDate });
    if (Object.keys(errors).length) return res.status(400).json({ message: "Please fix the highlighted fields.", errors });
    await events.updateOne({ _id }, { $set: { ...data, updatedAt: new Date().toISOString() } });
    res.json({ ...existing, ...data });
  })
);

// Private: delete (owner only) + remove its joins
app.delete(
  "/events/:id",
  verifyJWT,
  wrap(async (req, res) => {
    const _id = toId(req.params.id);
    const db = await getDb();
    const existing = _id && (await db.collection("events").findOne({ _id }));
    if (!existing) return res.status(404).json({ message: "Event not found." });
    if (existing.creatorEmail !== req.user.email) return res.status(403).json({ message: "You can only delete events you created." });
    await db.collection("events").deleteOne({ _id });
    await db.collection("joins").deleteMany({ eventId: _id });
    res.json({ deleted: true });
  })
);

// Private: have I joined this event?
app.get(
  "/events/:id/join-status",
  verifyJWT,
  wrap(async (req, res) => {
    const eventId = toId(req.params.id);
    const joined = eventId && (await (await getDb()).collection("joins").findOne({ eventId, userEmail: req.user.email }));
    res.json({ joined: Boolean(joined) });
  })
);

// Private: join
app.post(
  "/events/:id/join",
  verifyJWT,
  wrap(async (req, res) => {
    const eventId = toId(req.params.id);
    const db = await getDb();
    const event = eventId && (await db.collection("events").findOne({ _id: eventId }));
    if (!event) return res.status(404).json({ message: "Event not found." });
    if (event.eventDate < today()) return res.status(400).json({ message: "This event has already taken place." });
    try {
      await db.collection("joins").insertOne({
        eventId,
        userEmail: req.user.email,
        userName: req.user.name,
        userImage: req.user.image,
        joinedAt: new Date().toISOString(),
      });
    } catch (err) {
      if (err.code === 11000) return res.status(409).json({ message: "You have already joined this event." });
      throw err;
    }
    await db.collection("events").updateOne({ _id: eventId }, { $inc: { joinCount: 1 } });
    res.status(201).json({ joined: true });
  })
);

// Private: leave
app.delete(
  "/events/:id/join",
  verifyJWT,
  wrap(async (req, res) => {
    const eventId = toId(req.params.id);
    const db = await getDb();
    const result = eventId && (await db.collection("joins").deleteOne({ eventId, userEmail: req.user.email }));
    if (!result?.deletedCount) return res.status(404).json({ message: "You haven't joined this event." });
    await db.collection("events").updateOne({ _id: eventId }, { $inc: { joinCount: -1 } });
    res.json({ joined: false });
  })
);

// Private: events I joined, sorted by event date
app.get(
  "/joined-events",
  verifyJWT,
  wrap(async (req, res) => {
    const rows = await (await getDb())
      .collection("joins")
      .aggregate([
        { $match: { userEmail: req.user.email } },
        { $lookup: { from: "events", localField: "eventId", foreignField: "_id", as: "event" } },
        { $unwind: "$event" },
        { $replaceRoot: { newRoot: { $mergeObjects: ["$event", { joinedAt: "$joinedAt" }] } } },
        { $sort: { eventDate: 1 } },
      ])
      .toArray();
    res.json(rows);
  })
);

// Private: profile numbers
app.get(
  "/profile/stats",
  verifyJWT,
  wrap(async (req, res) => {
    const db = await getDb();
    const [created, joined] = await Promise.all([
      db.collection("events").countDocuments({ creatorEmail: req.user.email }),
      db.collection("joins").countDocuments({ userEmail: req.user.email }),
    ]);
    res.json({ created, joined });
  })
);

/* ---------- Errors ---------- */
app.use((_req, res) => res.status(404).json({ message: "Route not found." }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ message: "Something went wrong on the server." });
});

if (!process.env.VERCEL) app.listen(PORT, () => console.log(`Sohay API running on http://localhost:${PORT}`));

export default app;