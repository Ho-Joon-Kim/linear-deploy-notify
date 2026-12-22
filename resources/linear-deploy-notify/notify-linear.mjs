// Posts a deploy result as a comment on the Linear issues linked to the PR merged by this commit.
// Works from Jenkins and from GitHub Actions. On failure the comment carries the failed stage or step,
// the last log lines, and the full log uploaded to Linear.
//
// Env (required): LINEAR_API_KEY, GITHUB_TOKEN, RESULT (success|failure|cancelled), DEPLOY_ENV
// Env (Jenkins): GITHUB_REPO (owner/name), GIT_COMMIT, BUILD_URL, BUILD_NUMBER, LOG_FILE (failure only)
// Env (Actions): read from GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_RUN_ID, GITHUB_RUN_NUMBER; on failure
//   the logs of the failed jobs in this run are fetched unless LOG_FILE is set.
// Env (optional): LINEAR_TEAM_KEYS (comma separated; default: every team key in the workspace),
//   DRY_RUN=1 prints the comment instead of writing to Linear.
// Needs Node 18+ and no packages.
import { readFileSync } from "node:fs";

const env = process.env;
const TAIL_LINES = 100;
const dry = env.DRY_RUN === "1";
const actions = env.GITHUB_ACTIONS === "true";
const repo = env.GITHUB_REPO || env.GITHUB_REPOSITORY;
const sha = env.GIT_COMMIT || env.GITHUB_SHA;
const result = String(env.RESULT || "").toLowerCase();
const server = env.GITHUB_SERVER_URL || "https://github.com";
const buildNo = env.BUILD_NUMBER || env.GITHUB_RUN_NUMBER || "";
const buildUrl =
	env.BUILD_URL ||
	(actions ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : "");
const ciName = actions ? "GitHub Actions" : "Jenkins";

for (const [k, v] of Object.entries({
	LINEAR_API_KEY: env.LINEAR_API_KEY,
	GITHUB_TOKEN: env.GITHUB_TOKEN,
	"GITHUB_REPO or GITHUB_REPOSITORY": repo,
	"GIT_COMMIT or GITHUB_SHA": sha,
	RESULT: result,
	DEPLOY_ENV: env.DEPLOY_ENV,
})) {
	if (!v) {
		console.log(`Missing ${k}; skipping Linear comment.`);
		process.exit(0);
	}
}
const label = { success: "성공", failure: "실패", cancelled: "취소" }[result];
if (!label) {
	console.log(`RESULT=${result}; nothing to report.`);
	process.exit(0);
}

async function github(path, raw = false) {
	const res = await fetch(`https://api.github.com${path}`, {
		headers: {
			Authorization: `Bearer ${env.GITHUB_TOKEN}`,
			Accept: "application/vnd.github+json",
		},
	});
	if (!res.ok) throw new Error(`GitHub ${path}: ${res.status}`);
	return raw ? res.text() : res.json();
}

async function linear(query, variables) {
	const res = await fetch("https://api.linear.app/graphql", {
		method: "POST",
		headers: {
			Authorization: env.LINEAR_API_KEY,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ query, variables }),
	});
	const json = await res.json();
	if (json.errors) throw new Error(`Linear: ${JSON.stringify(json.errors)}`);
	return json.data;
}

// 1. PRs merged by this commit. A release PR (e.g. staging into main) rarely names issues itself,
// so the PRs that were merged into its head branch and ship with it are collected too.
const prs = (await github(`/repos/${repo}/commits/${sha}/pulls`)).filter(
	(p) => p.merged_at,
);
if (!prs.length) {
	console.log(`No merged PR for ${sha}; skipping Linear comment.`);
	process.exit(0);
}
const MAX_COMMITS = 300;
const shipped = new Map(); // PR number -> { pr, via } where via is the release PR, if any
for (const p of prs) shipped.set(p.number, { pr: p, via: null });
for (const p of prs) {
	const commits = [];
	for (let page = 1; commits.length < MAX_COMMITS; page++) {
		const batch = await github(
			`/repos/${repo}/pulls/${p.number}/commits?per_page=100&page=${page}`,
		);
		commits.push(...batch);
		if (batch.length < 100) break;
	}
	for (const c of commits.slice(0, MAX_COMMITS)) {
		let inner = [];
		try {
			inner = await github(`/repos/${repo}/commits/${c.sha}/pulls`);
		} catch (e) {
			console.log(`Skipping commit ${c.sha.slice(0, 8)}: ${e.message}`);
		}
		for (const q of inner) {
			if (q.merged_at && q.base.ref === p.head.ref && !shipped.has(q.number))
				shipped.set(q.number, { pr: q, via: p });
		}
	}
}

let keys = (env.LINEAR_TEAM_KEYS || "")
	.split(",")
	.map((k) => k.trim())
	.filter(Boolean);
if (!keys.length) {
	keys = (
		await linear("{ teams(first: 250) { nodes { key } } }")
	).teams.nodes.map((t) => t.key);
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const keyRe = new RegExp(`\\b(${keys.map(escape).join("|")})-(\\d+)\\b`, "gi");
const issuePrs = new Map(); // issue id -> shipped entries that mention it
for (const entry of shipped.values()) {
	const { pr } = entry;
	for (const m of `${pr.head.ref}\n${pr.title}\n${pr.body || ""}`.matchAll(
		keyRe,
	)) {
		const id = `${m[1].toUpperCase()}-${m[2]}`;
		if (!issuePrs.has(id)) issuePrs.set(id, []);
		if (!issuePrs.get(id).includes(entry)) issuePrs.get(id).push(entry);
	}
}
if (!issuePrs.size) {
	console.log(
		`No Linear issue key in ${shipped.size} PR(s) shipped by ${prs.map((p) => `#${p.number}`).join(", ")}; skipping.`,
	);
	process.exit(0);
}

// 2. Failure log: a Jenkins console log file, or the failed jobs of this Actions run
async function failureLog() {
	if (env.LOG_FILE) {
		// Jenkins' raw build log file carries hidden console notes and ANSI colors; drop both
		const log = readFileSync(env.LOG_FILE, "utf8")
			.replace(/\x1b\[8mha:[^\x1b]*\x1b\[0m/g, "")
			.replace(/\x1b\[[0-9;]*m/g, "");
		// Jenkins: only look before the post section; the failed stage is the last stage entered before it
		const at = log.indexOf("{ (Declarative: Post Actions)");
		const text = at > 0 ? log.slice(0, log.lastIndexOf("\n", at) + 1) : log;
		const stages = [...text.matchAll(/\[Pipeline\] \{ \(([^)]+)\)/g)]
			.map((m) => m[1])
			.filter((s) => !s.startsWith("Declarative:"));
		return { text, where: stages.at(-1) };
	}
	if (actions && env.GITHUB_RUN_ID) {
		const { jobs } = await github(
			`/repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}/jobs?per_page=100`,
		);
		const failed = jobs.filter((j) => j.conclusion === "failure");
		const parts = [];
		const where = [];
		for (const j of failed) {
			const step = (j.steps || []).find((s) => s.conclusion === "failure");
			where.push(step ? `${j.name} / ${step.name}` : j.name);
			try {
				parts.push(
					`===== ${j.name} =====\n${await github(`/repos/${repo}/actions/jobs/${j.id}/logs`, true)}`,
				);
			} catch (e) {
				parts.push(`===== ${j.name} =====\n(log not available: ${e.message})`);
			}
		}
		if (parts.length)
			return { text: parts.join("\n"), where: where.join(", ") };
	}
	return null;
}

async function uploadLog(text, filename) {
	const body = Buffer.from(text, "utf8");
	const up = (
		await linear(
			`mutation($contentType: String!, $filename: String!, $size: Int!) {
        fileUpload(contentType: $contentType, filename: $filename, size: $size) { success uploadFile { uploadUrl assetUrl headers { key value } } }
      }`,
			{ contentType: "text/plain", filename, size: body.length },
		)
	).fileUpload.uploadFile;
	const headers = {
		"Content-Type": "text/plain",
		"Cache-Control": "public, max-age=31536000",
	};
	for (const h of up.headers || []) headers[h.key] = h.value;
	const put = await fetch(up.uploadUrl, { method: "PUT", headers, body });
	if (!put.ok) throw new Error(`upload ${put.status}`);
	return up.assetUrl;
}

// 3. Comment body (Korean, read in Linear)
const link = (p) => `[#${p.number}](${p.html_url})`;
const lines = [
	`**${env.DEPLOY_ENV} 배포 ${label}** (${ciName}${buildNo ? ` #${buildNo}` : ""})`,
	"",
	"{{PR_LINE}}",
	`- 커밋: \`${String(sha).slice(0, 8)}\``,
];
if (buildUrl) lines.push(`- 빌드 기록: ${buildUrl}`);
if (result === "failure") {
	let log = null;
	try {
		log = await failureLog();
	} catch (e) {
		lines.push(
			`- 로그: 가져오지 못했습니다(${e.message}). 빌드 기록에서 보세요.`,
		);
	}
	if (log) {
		if (log.where) lines.push(`- 실패 단계: ${log.where}`);
		const filename = `${repo.split("/")[1]}-${env.DEPLOY_ENV}-${buildNo || sha.slice(0, 8)}.log`;
		try {
			const url = dry ? "DRY_RUN" : await uploadLog(log.text, filename);
			lines.push(`- 전체 로그: [${filename}](${url})`);
		} catch (e) {
			lines.push(
				`- 전체 로그: 올리지 못했습니다(${e.message}). 빌드 기록에서 보세요.`,
			);
		}
		const tail = log.text
			.trimEnd()
			.split("\n")
			.slice(-TAIL_LINES)
			.join("\n")
			.replace(/~~~/g, "~ ~ ~");
		lines.push(
			"",
			`+++ 로그 마지막 ${TAIL_LINES}줄`,
			"",
			"~~~",
			tail,
			"~~~",
			"",
			"+++",
		);
	}
}
const template = lines.join("\n");
const prLine = (entries) => {
	const direct = entries.filter((e) => !e.via).map((e) => link(e.pr));
	const viaRelease = entries.filter((e) => e.via);
	const parts = [];
	if (direct.length) parts.push(direct.join(", "));
	for (const e of viaRelease)
		parts.push(`${link(e.pr)} (${link(e.via)}로 함께 배포)`);
	return `- PR: ${parts.join(", ")}`;
};

// 4. One comment per issue
for (const [id, entries] of issuePrs) {
	const comment = template.replace("{{PR_LINE}}", prLine(entries));
	if (dry) {
		console.log(`--- ${id}\n${comment}`);
		continue;
	}
	try {
		const issue = (
			await linear(`query($id: String!) { issue(id: $id) { id identifier } }`, {
				id,
			})
		).issue;
		await linear(
			`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
			{ input: { issueId: issue.id, body: comment } },
		);
		console.log(`Commented on ${issue.identifier}.`);
	} catch (e) {
		console.log(`Comment on ${id} failed: ${e.message}`);
	}
}
