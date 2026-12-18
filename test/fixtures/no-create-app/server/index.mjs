import express from "express";
import { reportsRouter } from "./reports.mjs";

const app = express();
app.use("/api/reports", reportsRouter);
app.listen(process.env.PORT ?? 8080);
