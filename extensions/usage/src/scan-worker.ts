import { parentPort, workerData } from "node:worker_threads";

import { scan, type ScanInput } from "./scan.ts";

parentPort?.postMessage(await scan(workerData as ScanInput), []);
