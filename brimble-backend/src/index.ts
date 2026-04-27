import "dotenv/config";
import express from "express";
import { randomUUID } from "crypto";
import { mkdir, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { DeploymentStatus } from "@prisma/client";
import {
	cancelDeployment,
	deploymentEvents,
	executePipeline,
	getDeploymentLiveUrl,
	isDeploymentCanceledError,
	restartDeployment,
	stopDeployment,
} from "./services/deployService";
import { prisma } from "./lib/prisma";
import multer from "multer";
import AdmZip from "adm-zip";

const app = express();
const apiPort = Number(process.env.PORT) || 4000;
const publicBaseUrl = process.env.PUBLIC_BASE_URL || "http://localhost";
const uploadsRoot = path.join(tmpdir(), "brimble-uploads");
const upload = multer({ dest: path.join(tmpdir(), "brimble-upload-zips") });

async function ensureDatabaseSchema(): Promise<void> {
	await prisma.$executeRawUnsafe(`
		CREATE TABLE IF NOT EXISTS "Deployment" (
			"id" TEXT NOT NULL PRIMARY KEY,
			"gitUrl" TEXT NOT NULL,
			"status" TEXT NOT NULL,
			"imageTag" TEXT NOT NULL,
			"containerId" TEXT,
			"logs" TEXT NOT NULL DEFAULT '',
			"createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
		)
	`);
}

app.use(express.json());

function serializeDeployment(deployment: {
	id: string;
	gitUrl: string;
	status: DeploymentStatus;
	imageTag: string;
	containerId: string | null;
	logs: string;
	createdAt: Date;
}) {
	const isUpload = deployment.gitUrl.startsWith("upload://");
	const source = isUpload ? "Uploaded project" : deployment.gitUrl;
	const wasStoppedByUser =
		deployment.status === DeploymentStatus.FAILED &&
		deployment.logs.includes("[system] deployment stopped by user");
	const publicStatus = wasStoppedByUser ? "stopped" : deployment.status.toLowerCase();

	return {
		id: deployment.id,
		gitUrl: source,
		status: publicStatus,
		imageTag: deployment.imageTag,
		containerId: deployment.containerId,
		logs: deployment.logs,
		createdAt: deployment.createdAt,
		appPath: `/app/${deployment.id}`,
		liveUrl: getDeploymentLiveUrl(deployment.id),
	};
}

app.get("/health", (_req, res) => {
	res.json({ status: "ok" });
});

app.get("/api/deployments", async (_req, res) => {
	const deployments = await prisma.deployment.findMany({
		orderBy: { createdAt: "desc" },
	});

	res.json(deployments.map(serializeDeployment));
});

app.post("/api/deployments", async (req, res) => {
	const gitUrl = typeof req.body?.gitUrl === "string" ? req.body.gitUrl.trim() : "";

	if (!gitUrl) {
		res.status(400).json({ error: "gitUrl is required" });
		return;
	}

	try {
		new URL(gitUrl);
	} catch {
		res.status(400).json({ error: "gitUrl must be a valid URL" });
		return;
	}

	const deployment = await prisma.deployment.create({
		data: {
			id: randomUUID(),
			gitUrl,
			status: DeploymentStatus.PENDING,
			imageTag: `brimble-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
			logs: "",
		},
	});

	void executePipeline(deployment.id).catch((error) => {
		if (isDeploymentCanceledError(error)) {
			console.info(`Deployment ${deployment.id} canceled by user.`);
			return;
		}

		const message = error instanceof Error ? error.message : String(error);
		console.error(`Deployment ${deployment.id} failed: ${message}`);
	});

	res.status(202).json(serializeDeployment(deployment));
});

app.post("/api/deployments/upload", upload.single("project"), async (req, res) => {
	if (!req.file) {
		res.status(400).json({ error: "project file is required" });
		return;
	}

	const deploymentId = randomUUID();
	const sourceDir = path.join(uploadsRoot, deploymentId);

	try {
		await mkdir(sourceDir, { recursive: true });

		const zip = new AdmZip(req.file.path);
		zip.extractAllTo(sourceDir, true);

		const deployment = await prisma.deployment.create({
			data: {
				id: deploymentId,
				gitUrl: `upload://${sourceDir}`,
				status: DeploymentStatus.PENDING,
				imageTag: `brimble-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
				logs: "",
			},
		});

		void executePipeline(deployment.id).catch((error) => {
			if (isDeploymentCanceledError(error)) {
				console.info(`Deployment ${deployment.id} canceled by user.`);
				return;
			}

			const message = error instanceof Error ? error.message : String(error);
			console.error(`Deployment ${deployment.id} failed: ${message}`);
		});

		res.status(202).json(serializeDeployment(deployment));
	} finally {
		await rm(req.file.path, { force: true });
	}
});

app.post("/api/deployments/:id/cancel", async (req, res) => {
	const deploymentId = req.params.id;

	const didCancel = await cancelDeployment(deploymentId);

	if (!didCancel) {
		res.status(409).json({ error: "Deployment cannot be canceled in its current state." });
		return;
	}

	res.status(202).json({ id: deploymentId, status: "cancel_requested" });
});

app.post("/api/deployments/:id/stop", async (req, res) => {
	const deploymentId = req.params.id;

	try {
		const didStop = await stopDeployment(deploymentId);

		if (!didStop) {
			res.status(409).json({ error: "Deployment cannot be stopped in its current state." });
			return;
		}

		res.status(202).json({ id: deploymentId, status: "stopped" });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to stop deployment";
		res.status(500).json({ error: message });
	}
});

app.post("/api/deployments/:id/restart", async (req, res) => {
	const deploymentId = req.params.id;

	try {
		const didRestart = await restartDeployment(deploymentId);

		if (!didRestart) {
			res.status(409).json({ error: "Deployment cannot be restarted in its current state." });
			return;
		}

		res.status(202).json({ id: deploymentId, status: "restarted" });
	} catch (error) {
		const message = error instanceof Error ? error.message : "Failed to restart deployment";
		res.status(500).json({ error: message });
	}
});

app.get("/api/deployments/:id/logs", async (req, res) => {
	const deploymentId = req.params.id;
	const deployment = await prisma.deployment.findUnique({
		where: { id: deploymentId },
	});

	if (!deployment) {
		res.status(404).json({ error: "Deployment not found" });
		return;
	}

	res.setHeader("Content-Type", "text/event-stream");
	res.setHeader("Cache-Control", "no-cache");
	res.setHeader("Connection", "keep-alive");
	res.flushHeaders();

	if (deployment.logs) {
		res.write(`data: ${JSON.stringify({ id: deploymentId, text: deployment.logs })}\n\n`);
	}

	const onLog = (log: { id: string; text: string }) => {
		if (log.id !== deploymentId) {
			return;
		}

		res.write(`data: ${JSON.stringify(log)}\n\n`);
	};

	deploymentEvents.on("log", onLog);

	req.on("close", () => {
		deploymentEvents.off("log", onLog);
	});
});

void (async () => {
	try {
		await ensureDatabaseSchema();
		app.listen(apiPort, () => {
			console.log(`Backend listening on port ${apiPort}`);
		});
	} catch (error) {
		console.error("Failed to start backend", error);
		process.exit(1);
	}
})();
