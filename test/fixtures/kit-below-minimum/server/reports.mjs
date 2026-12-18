import express from "express";
import { db } from "@8loop/app-kit";

/* Express's Router is fine: the app itself is the kit's. res.cookie() is not. */
export const reportsRouter = express.Router();

reportsRouter.get("/", async (req, res) => {
  const { rows } = await db.query("select id, title from reports order by id");
  res.json({ data: rows, note: "// not a comment" });
});
