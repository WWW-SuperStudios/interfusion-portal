/** Deletes the folders it is given. The core's own thread and its file work go on meanwhile. */
import * as NodeFS from "node:fs";
import * as NodeWorkerThreads from "node:worker_threads";

for (const folder of NodeWorkerThreads.workerData as ReadonlyArray<string>)
  // A file another program still writes comes back once or twice, never for long.
  NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
