// Turns a failed build's log into a plain-language reason.
//
// The rules below run first and need nothing external, so the feature works on a
// free deployment. A language model is consulted only when one is configured, and
// only with the tail of the already-scrubbed log: never the project's source.
import type { Config } from './config.ts';
import { scrubber } from './scrub.ts';

export interface Explanation {
  summary: string;
  /** The log line the reason came from, when a rule matched one. */
  evidence?: string;
  source: 'rules' | 'model';
}

/** Lines sent to a model, and searched by the rules. */
const TAIL_LINES = 150;
const TAIL_CHARS = 6000;
const MODEL_TIMEOUT_MS = 20_000;

interface Rule {
  find: RegExp;
  say: (match: RegExpExecArray) => string;
}

// First match wins, so the specific causes come before the general ones.
const RULES: Rule[] = [
  {
    find: /CONNECT refused by proxy|TCP_DENIED/,
    say: () => 'The build tried to download from a host this server does not allow. '
      + 'Only package registries are reachable, so a dependency served from somewhere else cannot be fetched here.',
  },
  {
    find: /Could not (?:find|resolve) (?:artifact )?([\w.:+-]{3,80})/,
    say: (m) => `The dependency ${m[1]} could not be resolved. Check the name and version, `
      + 'and that it comes from Maven Central, Google or npm rather than a private repository.',
  },
  {
    find: /(?:^|\s)(?:error: )?(?:java\.lang\.)?OutOfMemoryError|Java heap space|GC overhead limit/,
    say: () => 'The build ran out of memory inside the sandbox. A smaller build, fewer Gradle workers '
      + 'or a larger memory limit on the server would be needed.',
  },
  {
    find: /AAPT: error: (.{3,160})/,
    say: (m) => `An Android resource is wrong: ${m[1].trim()}. This is usually a typo in XML, `
      + 'a missing drawable or a reference to a resource that does not exist.',
  },
  {
    find: /^e: file:\/\/(?:.*\/)?([\w.$-]+\.kts?):(\d+):\d+ (.{3,160})$/m,
    say: (m) => `Kotlin does not compile: ${m[1]} line ${m[2]}, ${m[3].trim()}`,
  },
  {
    find: /^(?:.*\/)?([\w$-]+\.java):(\d+): error: (.{3,160})$/m,
    say: (m) => `Java does not compile: ${m[1]} line ${m[2]}, ${m[3].trim()}`,
  },
  {
    find: /Unsupported class file major version|requires JVM target|Inconsistent JVM-target|has been compiled by a more recent version/,
    say: () => 'The project expects a different Java version from the one this server builds with. '
      + 'Set sourceCompatibility, targetCompatibility and the Kotlin jvmTarget to Java 17.',
  },
  {
    find: /Failed to install the following (?:Android )?SDK packages|package is not available|Observed package id '([^']{3,60})'/,
    say: (m) => `The build asked for an Android SDK component that is not installed here${m[1] ? ` (${m[1]})` : ''}. `
      + 'Downloading SDK packages during a build is switched off, so the project must use an installed version.',
  },
  {
    find: /npm error|ERESOLVE|npm could not install/,
    say: () => 'Installing the npm packages failed. A version conflict in package.json or a package that is not '
      + 'on the public registry is the usual cause; the lock file must also match package.json.',
  },
  {
    find: /flet build failed|serious_python|Error building Flet app/,
    say: () => 'Packaging the Python app failed. Check that the dependencies install on Python 3.14 and that '
      + 'main.py runs locally with `flet run`.',
  },
  {
    find: /Read-only file system/,
    say: () => 'The build tried to write outside the folders it is allowed to use. Builds can only write to the '
      + 'project copy and their own home directory.',
  },
  {
    find: /Execution failed for task '([^']{3,80})'/,
    say: (m) => `Gradle task ${m[1]} failed. The lines above it in the log say why.`,
  },
];

export function explainFromRules(log: string, exitCode: number | null): Explanation | undefined {
  if (exitCode === 124) {
    return { summary: 'The build passed the time limit and was stopped. Large projects can need a longer limit.', source: 'rules' };
  }
  if (exitCode === 137) {
    return { summary: 'The build was stopped because it used all the memory it was given.', source: 'rules' };
  }
  const tail = log.split('\n').slice(-TAIL_LINES).join('\n');
  for (const rule of RULES) {
    const match = rule.find.exec(tail);
    if (match) return { summary: rule.say(match), evidence: match[0].slice(0, 200).trim(), source: 'rules' };
  }
  return undefined;
}

interface ChatResponse { choices?: { message?: { content?: unknown } }[] }

/** Any OpenAI-compatible endpoint. Returns nothing if it is slow, unreachable or odd. */
async function askModel(config: Config, log: string, exitCode: number | null): Promise<Explanation | undefined> {
  if (!config.llm) return undefined;
  const clean = scrubber();
  const tail = log.split('\n').slice(-TAIL_LINES).map(clean).join('\n').slice(-TAIL_CHARS);
  const body = {
    model: config.llm.model,
    temperature: 0,
    max_tokens: 160,
    messages: [
      {
        role: 'system',
        content: 'You explain Android build failures to the developer who submitted the code. '
          + 'Answer in two or three plain sentences: what failed, and what to change in the project. '
          + 'Use only what the log shows. Never invent file names, versions or numbers. '
          + 'If the log does not say why it failed, say exactly that.',
      },
      { role: 'user', content: `The build exited with code ${exitCode ?? 'unknown'}. The end of its log:\n\n${tail}` },
    ],
  };
  const response = await fetch(`${config.llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`the model endpoint answered ${response.status}`);
  const content = ((await response.json()) as ChatResponse).choices?.[0]?.message?.content;
  if (typeof content !== 'string' || content.trim().length < 20) return undefined;
  return { summary: clean(content.trim().slice(0, 600)), source: 'model' };
}

/**
 * A reason for a failed build, or nothing when neither the rules nor a model can tell.
 * Never throws: an explanation is a nicety, and must not cost a job its result.
 */
export async function explain(config: Config, log: string, exitCode: number | null): Promise<Explanation | undefined> {
  const fromRules = explainFromRules(log, exitCode);
  if (!config.llm) return fromRules;
  try {
    return (await askModel(config, log, exitCode)) ?? fromRules;
  } catch (error) {
    console.error('explain:', (error as Error).message);
    return fromRules;
  }
}
