import express from "express";
import "dotenv/config";
import { MongoClient } from "mongodb";

const app = express();

const port = 8000;


const client = new MongoClient(process.env.MONGODB_URI);

export async function connectToMongoDB() {
    try {
        await client.connect();
        console.log("You successfully connected to MongoDB!");
        return client;
    } catch (err) {
        console.dir(err);
    }
}

const mongoClient = await connectToMongoDB();
const db = mongoClient.db();
const users = db.collection("users");


app.get("/", (req, res) => {
    res.send("Hello World from PH..");
});

app.post("/products", async (req, res) => {
    const data = req.body;
    const result = await users.insertOne(data);
    res.send(result);
});

app.listen(port, () => {
    console.log(`Example app listening on port ${port}`);
});
