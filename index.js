import express from 'express';
import cors from 'cors';
import { MongoClient, ObjectId } from 'mongodb';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import 'dotenv/config';

const app = express();
const PORT = process.env.PORT || 8000;

const AUTH_URL = process.env.BETTER_AUTH_URL;
if (!AUTH_URL) {
  throw new Error('BETTER_AUTH_URL is missing from .env');
}

const authUrl = AUTH_URL.replace(/\/$/, '');
const JWKS = createRemoteJWKSet(new URL('/api/auth/jwks', `${authUrl}/`));

const allowedOrigins = [
  process.env.CLIENT_URL,
  process.env.BETTER_AUTH_URL,
  'http://localhost:3000',
]
  .filter(Boolean)
  .map((origin) => origin.replace(/\/$/, ''));

app.use(
  cors({
    origin(origin, callback) {
      // Postman, curl বা server-to-server requests (origin undefined হতে পারে)
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/$/, '');
      if (allowedOrigins.includes(normalizedOrigin)) {
        return callback(null, true);
      }
      return callback(new Error(`Not allowed by CORS: ${origin}`));
    },
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization'],
  }),
);

app.use(express.json());

// .env-এর MONGODB_URI ব্যবহার করা হচ্ছে (fallback হিসেবে MONGODB_URL রাখা হয়েছে)
const mongoUrl = process.env.MONGODB_URI || process.env.MONGODB_URL;
if (!mongoUrl) {
  throw new Error('MONGODB_URI is missing from .env');
}

const client = new MongoClient(mongoUrl);

let studioCollection;
let bookingCollection;

const verifyToken = async (req, res, next) => {
  const authorization = req.headers.authorization;
  const token = authorization?.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : null;

  if (!token) {
    return res.status(401).send({ msg: 'Missing Bearer token' });
  }

  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: authUrl,
      audience: authUrl,
    });
    req.user = payload;
    next();
  } catch (error) {
    console.error('JWT verification failed:', error.message);
    return res.status(401).send({ msg: 'Invalid or expired token' });
  }
};

async function startServer() {
  try {
    await client.connect();
    console.log('Successfully connected to MongoDB');

    const db = client.db('assaingment-8');
    studioCollection = db.collection('studios');
    bookingCollection = db.collection('bookings');

    app.get('/', (req, res) => {
      res.send('StudioSpace Server is running');
    });

    app.get('/studios', async (req, res) => {
      try {
        const email = req.query.email;
        const query = email ? { hostEmail: email } : {};
        const studios = await studioCollection.find(query).toArray();
        res.send(studios);
      } catch (error) {
        res.status(500).send({ message: 'Failed to load studios' });
      }
    });

    app.get('/studios/:id', async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(400).send({ message: 'Invalid ID' });
        }
        const studio = await studioCollection.findOne({
          _id: new ObjectId(req.params.id),
        });
        if (!studio) {
          return res.status(404).send({ message: 'Studio not found' });
        }
        res.send(studio);
      } catch (error) {
        res.status(500).send({ message: 'Failed to load studio' });
      }
    });

    app.get('/bookings', async (req, res) => {
      try {
        const { email, hostEmail, studioId } = req.query;
        const query = {};
        if (email) {
          query.userEmail = email;
        } else if (studioId) {
          if (!ObjectId.isValid(studioId)) {
            return res.status(400).send({ message: 'Invalid studio ID' });
          }
          query.studioId = studioId;
        } else if (hostEmail) {
          const hostStudios = await studioCollection
            .find({ hostEmail })
            .project({ _id: 1 })
            .toArray();
          const ids = hostStudios.map((studio) => studio._id.toString());
          query.studioId = { $in: ids };
        }
        const bookings = await bookingCollection
          .find(query)
          .sort({ createdAt: -1 })
          .toArray();
        res.send(bookings);
      } catch (error) {
        res.status(500).send({ message: 'Failed to load bookings' });
      }
    });

    const createStudioHandler = async (req, res) => {
      try {
        const result = await studioCollection.insertOne({
          ...req.body,
          createdAt: new Date(),
        });
        res
          .status(201)
          .send({ message: 'Studio added', insertedId: result.insertedId });
      } catch (error) {
        res.status(500).send({ message: 'Failed to save studio' });
      }
    };

    app.post('/add-studio', verifyToken, createStudioHandler);
    app.post('/api/studios', verifyToken, createStudioHandler);

    app.patch('/studios/:id', verifyToken, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(400).send({ message: 'Invalid ID' });
        }
        const { _id, hostEmail, hostName, ...updateData } = req.body;
        const result = await studioCollection.updateOne(
          { _id: new ObjectId(req.params.id) },
          { $set: updateData },
        );
        res.send({ message: 'Studio updated', result });
      } catch (error) {
        res.status(500).send({ message: 'Failed to update studio' });
      }
    });

    app.delete('/studios/:id', verifyToken, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(400).send({ message: 'Invalid ID' });
        }
        const result = await studioCollection.deleteOne({
          _id: new ObjectId(req.params.id),
        });
        res.send({ message: 'Studio deleted', result });
      } catch (error) {
        res.status(500).send({ message: 'Failed to delete studio' });
      }
    });

    const createBookingHandler = async (req, res) => {
      try {
        const { studioId, date, startTime, endTime, bookingDate } = req.body;
        const finalDate = date || bookingDate;

        if (!studioId || !finalDate || !startTime || !endTime) {
          return res.status(400).send({ message: 'Missing required fields' });
        }

        const conflictingBooking = await bookingCollection.findOne({
          studioId,
          status: { $in: ['Confirmed', 'Pending'] },
          $or: [{ date: finalDate }, { bookingDate: finalDate }],
          startTime: { $lt: endTime },
          endTime: { $gt: startTime },
        });

        if (conflictingBooking) {
          return res.status(409).send({
            message: `Slot ${startTime}-${endTime} on ${finalDate} already booked`,
          });
        }

        const result = await bookingCollection.insertOne({
          ...req.body,
          date: finalDate,
          status: req.body.status || 'Pending',
          createdAt: new Date(),
        });
        res.status(201).send(result);
      } catch (error) {
        console.error('Booking error:', error);
        res.status(500).send({ message: 'Failed to book' });
      }
    };

    app.post('/bookings', verifyToken, createBookingHandler);
    app.post('/api/bookings', verifyToken, createBookingHandler);

    app.patch('/bookings/:id', verifyToken, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(400).send({ message: 'Invalid ID' });
        }
        const allowedStatuses = [
          'Pending',
          'Confirmed',
          'Completed',
          'Cancelled',
        ];
        if (req.body.status && !allowedStatuses.includes(req.body.status)) {
          return res.status(400).send({ message: 'Invalid status' });
        }

        const result = await bookingCollection.updateOne(
          { _id: new ObjectId(req.params.id) },
          { $set: { status: req.body.status } },
        );
        res.send({ message: 'Booking status updated', result });
      } catch (error) {
        res.status(500).send({ message: 'Failed to update booking' });
      }
    });

    app.delete('/bookings/:id', verifyToken, async (req, res) => {
      try {
        if (!ObjectId.isValid(req.params.id)) {
          return res.status(400).send({ message: 'Invalid ID' });
        }
        const result = await bookingCollection.deleteOne({
          _id: new ObjectId(req.params.id),
        });
        res.send({ message: 'Booking deleted', result });
      } catch (error) {
        res.status(500).send({ message: 'Failed to delete booking' });
      }
    });

    app.listen(PORT, () => {
      console.log(`Server running at http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('Error starting server:', error);
  }
}

startServer();