/**
 * get-and-install-msix.ts
 * ------------------------------------------------------------
 * Fetches a Microsoft Store app's download links from
 * store.rg-adguard.net, extracts the highest-version
 * .msixbundle URL (excluding .BlockMap files), optionally
 * terminates a running instance of the app, downloads the
 * bundle, then installs it on Windows via PowerShell's
 * Add-AppxPackage.
 *
 * Run examples:
 *   bun run get-and-install-msix.ts
 *   bun run get-and-install-msix.ts --productId 9nksqgp7f2nh --appName WhatsAppDesktop --processName WhatsApp.Root
 *   bun run get-and-install-msix.ts --productId 9nbdxk71nk08 --appName WhatsAppBeta --ring WIS --no-admin
 * ------------------------------------------------------------
 */

// ---------------------------------------------------------------------------
// 1. CLI ARGUMENT PARSING
// ---------------------------------------------------------------------------
interface CliArgs {
	productId: string
	ring: string
	lang: string
	appNamePattern: string
	architectures: string[]
	outputPath: string
	requireAdmin: boolean
	processName: string // process(es) to terminate before install; use "null" to skip
}

const DEFAULTS: CliArgs = {
	productId: "9nksqgp7f2nh",
	ring: "RP",
	lang: "en-US",
	appNamePattern: "WhatsAppDesktop",
	architectures: ["neutral", "x64", "arm64"],
	outputPath: "./downloads",
	requireAdmin: true,
	processName: "",
}

function parseArgs(argv: string[]): CliArgs {
	const args = { ...DEFAULTS }
	for (let i = 0; i < argv.length; i++) {
		const key = argv[i]
		switch (key) {
			case "--productId":
				args.productId = argv[++i] ?? DEFAULTS.productId
				break
			case "--ring":
				args.ring = argv[++i] ?? DEFAULTS.ring
				break
			case "--lang":
				args.lang = argv[++i] ?? DEFAULTS.lang
				break
			case "--appName":
				args.appNamePattern = argv[++i] ?? DEFAULTS.appNamePattern
				break
			case "--arch":
				args.architectures =
					argv[++i]?.split(",").map(s => s.trim()) ?? DEFAULTS.architectures
				break
			case "--out":
				args.outputPath = argv[++i] ?? DEFAULTS.outputPath
				break
			case "--processName":
				args.processName = argv[++i] ?? ""
				break
			case "--no-admin":
				args.requireAdmin = false
				break
			case "--help":
			// biome-ignore lint/suspicious/noFallthroughSwitchClause: <expected>
			case "-h":
				printHelp()
				process.exit(0)
			default:
				console.log(
					`\x1b[33m[WARN]\x1b[0m Unrecognized argument "${key}" — ignoring`
				)
		}
	}
	if (args.productId === DEFAULTS.productId && !args.processName) {
		args.processName = "WhatsApp.Root"
	}
	return args
}

function printHelp() {
	console.log(`
Usage: bun run get-and-install-msix.ts [options]

Options:
  --productId <id>      Microsoft Store ProductId (default: ${DEFAULTS.productId})
  --ring <ring>          Release ring: RP, WIS, WIF, etc. (default: ${DEFAULTS.ring})
  --lang <locale>        Locale, e.g. en-US (default: ${DEFAULTS.lang})
  --appName <pattern>    Package name substring to match (default: ${DEFAULTS.appNamePattern})
  --arch <list>          Comma-separated architectures (default: ${DEFAULTS.architectures.join(",")})
  --out <path>           Download output directory (default: ${DEFAULTS.outputPath})
  --processName <list>   Comma-separated process name(s) to close before install (default: ${DEFAULTS.processName})
  --no-admin             Skip elevation hint for the install step
  -h, --help             Show this help message
`)
}

const CONFIG = parseArgs(Bun.argv.slice(2))
const API_URL = "https://store.rg-adguard.net/api/GetFiles"

// ---------------------------------------------------------------------------
// 2. LOGGING HELPERS
// ---------------------------------------------------------------------------
const log = {
	info: (msg: string) => console.log(`\x1b[36m[INFO]\x1b[0m ${msg}`),
	ok: (msg: string) => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`),
	warn: (msg: string) => console.log(`\x1b[33m[WARN]\x1b[0m ${msg}`),
	error: (msg: string) => console.error(`\x1b[31m[ERROR]\x1b[0m ${msg}`),
	step: (n: number, msg: string) =>
		console.log(`\n\x1b[35m[STEP ${n}]\x1b[0m ${msg}`),
}

// ---------------------------------------------------------------------------
// 3. FETCH the GetFiles response (RAW HTML — hrefs live only here,
//    never test regex against document.textContent, which strips attributes)
// ---------------------------------------------------------------------------
async function fetchStorePage(): Promise<string> {
	log.step(1, `Requesting package listing for productId=${CONFIG.productId}`)

	const body = `type=ProductId&url=${CONFIG.productId}&ring=${CONFIG.ring}&lang=${CONFIG.lang}`

	const res = await fetch(API_URL, {
		method: "POST",
		headers: {
			accept: "*/*",
			"accept-language": "en-US,en;q=0.9",
			"cache-control": "no-cache",
			"content-type": "application/x-www-form-urlencoded",
			pragma: "no-cache",
			Referer: "https://store.rg-adguard.net/",
		},
		body,
	})

	if (!res.ok) {
		throw new Error(
			`GetFiles request failed: HTTP ${res.status} ${res.statusText}`
		)
	}

	const html = await res.text()
	if (!html || html.length < 100) {
		throw new Error("GetFiles response looked empty or malformed")
	}

	log.ok(`Received response (${html.length} chars)`)
	return html
}

// ---------------------------------------------------------------------------
// 4. PARSE anchors, filter, and pick the HIGHEST version
// ---------------------------------------------------------------------------
interface LinkCandidate {
	url: string
	fileName: string
	version: number[]
}

function parseVersion(fileName: string): number[] {
	const m = fileName.match(/_(\d+(?:\.\d+)+)_/)
	if (!m?.[1]) return [0]
	return m[1].split(".").map(Number)
}

function compareVersions(a: number[], b: number[]): number {
	const len = Math.max(a.length, b.length)
	for (let i = 0; i < len; i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0)
		if (diff !== 0) return diff
	}
	return 0
}

function extractMsixUrl(html: string): LinkCandidate {
	log.step(2, "Parsing anchor tags for matching .msixbundle links")

	const scopeMatch = html.match(/id=["']selectBoxInfo["'][\s\S]*?<\/table>/i)
	const scope = scopeMatch ? scopeMatch[0] : html

	const anchorRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi

	const archAlternation = CONFIG.architectures.join("|")
	const nameRegex = new RegExp(
		`${CONFIG.appNamePattern}.*?_(?:${archAlternation})_~_.*?\\.msixbundle$`,
		"i"
	)

	const candidates: LinkCandidate[] = []
	let m: RegExpExecArray | null

	// biome-ignore lint/suspicious/noAssignInExpressions: <its fine>
	while ((m = anchorRegex.exec(scope)) !== null) {
		if (!m[1] || !m[2]) continue
		const href = m[1].trim()
		const text = m[2].replace(/<[^>]+>/g, "").trim()

		if (/\.blockmap$/i.test(text)) continue // skip BlockMap entries
		if (!nameRegex.test(text)) continue

		candidates.push({ url: href, fileName: text, version: parseVersion(text) })
	}

	if (candidates.length === 0) {
		throw new Error(
			`No anchor matched pattern "${nameRegex}". Check --appName, --productId, or --arch values.`
		)
	}

	candidates.sort((a, b) => compareVersions(b.version, a.version)) // descending
	if (!candidates[0]) {
		throw new Error("No candidates found")
	}

	if (candidates.length > 1) {
		log.info(`Found ${candidates.length} matching bundle(s):`)
		candidates.forEach(c => void log.info(`  - ${c.fileName}`))
		log.warn(`Selecting highest version: ${candidates[0].fileName}`)
	} else {
		log.ok(`Matched file: ${candidates[0].fileName}`)
	}

	return candidates[0]
}

// ---------------------------------------------------------------------------
// 5. DOWNLOAD the selected bundle — with live progress bar
// ---------------------------------------------------------------------------
function renderProgressBar(
	received: number,
	total: number,
	barWidth = 30
): string {
	const pct = total > 0 ? Math.min(received / total, 1) : 0
	const filled = Math.round(barWidth * pct)
	const bar = "█".repeat(filled) + "░".repeat(barWidth - filled)
	const mb = (n: number) => (n / 1024 / 1024).toFixed(2)
	const pctLabel = (pct * 100).toFixed(1).padStart(5)

	return total > 0
		? `[${bar}] ${pctLabel}%  ${mb(received)} MB / ${mb(total)} MB`
		: `[${bar}]  ${mb(received)} MB downloaded (size unknown)`
}

async function downloadBundle(link: LinkCandidate): Promise<string> {
	log.step(3, `Downloading ${link.fileName}`)

	const res = await fetch(link.url)
	if (!res.ok) {
		throw new Error(`Download failed: HTTP ${res.status} ${res.statusText}`)
	}
	if (!res.body) {
		throw new Error("Response body is null — cannot stream download")
	}

	const totalBytes = Number(res.headers.get("content-length") ?? 0)

	await Bun.$`mkdir -p ${CONFIG.outputPath}`.quiet().catch(() => {})
	const outPath = `${CONFIG.outputPath}/${link.fileName}`

	const reader = res.body.getReader()
	const chunks: Uint8Array[] = []
	let received = 0
	let lastRender = 0

	while (true) {
		const { done, value } = await reader.read()
		if (done) break

		chunks.push(value)
		received += value.byteLength

		// Throttle re-render to ~10 times/sec to avoid flooding the terminal
		const now = Date.now()
		if (now - lastRender > 100 || received === totalBytes) {
			process.stdout.write(`\r${renderProgressBar(received, totalBytes)}`)
			lastRender = now
		}
	}

	process.stdout.write("\n") // move past the progress line

	const buffer = new Uint8Array(received)
	let offset = 0
	for (const chunk of chunks) {
		buffer.set(chunk, offset)
		offset += chunk.byteLength
	}

	await Bun.write(outPath, buffer)

	log.ok(`Saved to ${outPath} (${(received / 1024 / 1024).toFixed(2)} MB)`)
	return outPath
}

// ---------------------------------------------------------------------------
// 6. TERMINATE running app process(es) before install
//    (kills only the named app process — NOT RuntimeBroker.exe, which is
//    shared infrastructure across all UWP apps and unsafe to target broadly)
// ---------------------------------------------------------------------------
async function terminateRunningApp(processNames: string): Promise<void> {
	log.step(4, `Checking for running process(es): ${processNames}`)

	const nameList = processNames
		.split(",")
		.map(s => s.trim())
		.filter(Boolean)

	if (nameList.length === 0) {
		log.info("No process names configured — skipping termination step")
		return
	}

	const psNameArray = nameList.map(n => `"${n}"`).join(",")

	const psScript = `
    $ErrorActionPreference = "Stop"
    $names = @(${psNameArray})
    $killed = @()
    try {
      foreach ($name in $names) {
        $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
        if (-not $procs) { continue }
        foreach ($p in $procs) {
          try {
            Stop-Process -Id $p.Id -Force -ErrorAction Stop
            $killed += "$($p.ProcessName) (PID $($p.Id))"
          } catch {
            Write-Warning "Could not stop $($p.ProcessName) PID $($p.Id): $($_.Exception.Message)"
          }
        }
      }
      if ($killed.Count -eq 0) {
        Write-Output "NO_PROCESS_FOUND"
      } else {
        Start-Sleep -Milliseconds 500
        $killed | ForEach-Object { Write-Output "KILLED: $_" }
      }
      Write-Output "TERMINATE_SUCCESS"
    } catch {
      Write-Error "TERMINATE_FAILED: $($_.Exception.Message)"
      exit 1
    }
  `

	const proc = Bun.spawn(
		[
			"powershell",
			"-NoProfile",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			psScript,
		],
		{ stdout: "pipe", stderr: "pipe" }
	)

	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])

	stdout
		.split("\n")
		.map(l => l.trim())
		.filter(Boolean)
		.forEach(line => {
			if (line === "NO_PROCESS_FOUND") {
				log.info(`No matching running process found — nothing to close`)
			} else if (line.startsWith("KILLED:")) {
				log.ok(line.replace("KILLED: ", "Closed "))
			} else if (line !== "TERMINATE_SUCCESS") {
				log.info(line)
			}
		})

	if (exitCode !== 0) {
		throw new Error(
			`Process termination failed (exit code ${exitCode}): ${stderr.trim()}`
		)
	}
}

// ---------------------------------------------------------------------------
// 7. INSTALL via PowerShell (best error handling: try/catch + exit codes)
// ---------------------------------------------------------------------------
async function installBundle(filePath: string): Promise<void> {
	log.step(5, "Installing package via PowerShell (Add-AppxPackage)")

	const resolvedPath = (await import("node:path")).resolve(filePath)

	const psScript = `
    $ErrorActionPreference = "Stop"
    try {
      Add-AppxPackage -Path "${resolvedPath}"
      Write-Output "INSTALL_SUCCESS"
    } catch {
      Write-Error "INSTALL_FAILED: $($_.Exception.Message)"
      exit 1
    }
  `

	const proc = Bun.spawn(
		[
			"powershell",
			"-NoProfile",
			"-ExecutionPolicy",
			"Bypass",
			"-Command",
			psScript,
		],
		{ stdout: "pipe", stderr: "pipe" }
	)

	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])

	if (stdout.trim()) log.info(stdout.trim())

	if (exitCode !== 0) {
		throw new Error(
			`PowerShell install failed (exit code ${exitCode}): ${stderr.trim()}`
		)
	}

	log.ok("Package installed successfully")
}

// ---------------------------------------------------------------------------
// 8. MAIN — orchestration with top-level error handling
// ---------------------------------------------------------------------------
async function main() {
	const start = performance.now()
	try {
		log.info(`Config: ${JSON.stringify(CONFIG, null, 2)}`)

		const html = await fetchStorePage()
		const link = extractMsixUrl(html)
		const filePath = await downloadBundle(link)
		await terminateRunningApp(CONFIG.processName)
		await installBundle(filePath)

		const elapsed = ((performance.now() - start) / 1000).toFixed(1)
		log.ok(`Done in ${elapsed}s 🎉`)
		process.exit(0)
	} catch (err) {
		log.error(err instanceof Error ? err.message : String(err))
		process.exit(1)
	}
}

main()
