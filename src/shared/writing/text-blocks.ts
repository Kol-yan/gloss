// Finds the parts of a text that are not a person's own sentences: code, data,
// logs, commands with their output, quoted mail, and small things inside a
// sentence such as links, paths and `inline code`.
//
// A line is judged first, then its block. "Sure" lines have a form prose never
// has. "Maybe" lines look a little like code; they count only next to a sure
// line. So "return the book" is prose alone and code inside a script.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { englishWeight, isSentenceWord } from "./english-words";
import { remembered } from "./remembered";

export type TextRange = { start: number; end: number };
type Line = TextRange & { text: string; indent: number };
type Verdict = "prose" | "maybe" | "sure";

// A minified file is one long line. Its beginning is enough to judge it.
const JUDGED_LENGTH = 1000;

function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (const match of text.matchAll(/\r\n|[\n\r\u2028\u2029]/gu)) {
    lines.push(line(text, start, match.index));
    start = match.index + match[0].length;
  }
  lines.push(line(text, start, text.length));
  return lines;
}

function line(text: string, start: number, end: number): Line {
  const raw = text.slice(start, Math.min(end, start + JUDGED_LENGTH));
  const trimmed = raw.trim();
  // Long runs of spaces say nothing and make patterns slow.
  return { start, end, text: trimmed.replace(/[^\S\t]{3,}|\t{3,}/gu, (run) => run.slice(0, 2)), indent: trimmed ? raw.length - raw.trimStart().length : 0 };
}

const WORD = /(?<![\p{L}\p{N}_.$@#/\\-])[\p{L}][\p{L}\p{M}'\u2019]*(?![\p{L}\p{N}_$(\[=\\]|\.\p{L})/gu;
const STRING = /"(?:[^"\\]|\\.)*"|(?<!\p{L})'(?:[^'\\]|\\.)*'|`[^`]*`/gu;

type Prose = { known: number; total: number; sentence: boolean };

/** What the words of a line say, without strings and names glued to symbols. */
function readProse(text: string): Prose {
  let known = 0;
  let total = 0;
  let joints = 0;
  for (const [word] of text.replace(STRING, " \" ").matchAll(WORD)) {
    total += 1;
    if (englishWeight(word === "I" ? word : word.toLowerCase()) > 0) known += 1;
    if (isSentenceWord(word)) joints += 1;
  }
  return { known, total, sentence: total >= 3 && joints >= 1 && known >= 2 && known * 2 >= total };
}

const NAME = "[\\p{L}_$][\\p{L}\\p{N}_$]*";
const rule = (source: string, flags = "u"): RegExp => new RegExp(source, flags);

// Forms no sentence has, whatever words stand inside.
const SURE: readonly RegExp[] = [
  // Logs and stack traces.
  /^[[(]?\d{4}[-/.]\d\d[-/.]\d\d[T ,]+\d\d:\d\d:\d\d/u,
  /^[[(]?\d\d?:\d\d:\d\d(?:[.,]\d+)?[\])]?\s+\S/u,
  /^[[(]?\d{4}[-/.]\d\d[-/.]\d\d[T ,]+\d\d:\d\d\S*\s+\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL)\b/u,
  /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}\d{1,2} \d\d:\d\d:\d\d /u,
  /^\[?(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL)(?:\]|:|\s+\[|\s{2,}|\s+[\w.]+:)/u,
  /^\d{1,3}(?:\.\d{1,3}){3} \S+ \S+ \[/u,
  /^at\s+(?:async\s+)?(?:new\s+)?[\w$.<>[\]/ ]*\(.*\)$/u,
  /^at\s+\S+:\d+(?::\d+)?$/u,
  /^Traceback \(most recent call last\)/u,
  /^File "[^"]+", line \d+/u,
  /^(?:Caused by: |Exception in thread .*)?(?:[\w$]+\.)*[A-Z]\w*(?:Error|Exception)(?::\s|$)/u,
  /^npm (?:ERR!|WARN|error|warn)\b/u,
  /^\S+\.\w{1,5}:\d+(?::\d+)?(?::|\s|$)/u,
  /^(?:error|warning)(?:\[\w+\]|\s+[A-Z]{1,3}\d+)?: .*(?:\bTS\d+|\[\w+\]|expected `|found `)/u,
  // Changes shown by a version control system.
  /^diff --git\b|^@@ -\d+|^index [0-9a-f]{6,}\.\.[0-9a-f]{6,}|^(?:---|\+\+\+) (?:[ab]\/|\/dev\/null)/u,
  // Commands after a prompt.
  /^(?:[\w.-]+@[\w.-]+[:\w~/.\- ]*)?[$%] [a-z./~][\w./~-]*(?:\s|$)(?=.*[-/.|&=]|\S*\s?\S*$)/u,
  /^PS [A-Z]:\\.*>/u, /^[A-Z]:\\[^>]*>/u, /^(?:>>>|\.\.\.|In \[\d+\]:|Out\[\d+\]:) ?/u,
  // Imports and directives.
  /^import\s+[\w.$*]+(?:\s*,\s*[\w.$*]+)*(?:\s+as\s+\w+)?\s*;?$/u,
  /^import\s*(?:type\s*)?(?:[\w*{}\s,$]+\s*from\s*)?["'][^"']+["']/u,
  /^from\s+[\w.]+\s+import\s+\S/u,
  /^import\s+static\s+[\w.*]+;$/u,
  /^#\s*(?:include\s*[<"]|define\s+\w+|ifn?def\s+\w+|endif\b|pragma\s+\w)|^#!\s*\//u,
  /^(?:using(?:\s+namespace)?|package|namespace|use)\s+[\w.:\\{}, *]+;$/u, /^package\s+[a-z]\w*$/u,
  /^@[\w.]+\(.*\)$/u, /^["']use (?:strict|client|server)["'];?$/u,
  // Declarations.
  rule(`^(?:export\\s+)?(?:const|let|var)\\s+(?:mut\\s+)?(?:${NAME}(?:\\s*:\\s*[^=]+)?\\s*=|[{[].*[}\\]]\\s*=|[{[]\\s*$|${NAME}(?:\\s*:\\s*[\\w<>[\\]|]+)?;)`),
  rule(`^(?:(?:export|default|async|public|private|protected|static|pub|override|final|abstract|unsafe|inline)(?:\\(\\w+\\))?\\s+)*(?:function\\*?|def|fn|func|fun|sub)\\s*(?:\\([^)]*\\)\\s*)?${NAME}?(?:<[^>]*>)?\\(`),
  rule(`^(?:(?:export|default|public|private|protected|static|pub|final|abstract|sealed|data)\\s+)*(?:class|interface|struct|enum|trait|impl|object|namespace|module)\\s+${NAME}(?:<[^>]*>)?(?:\\([^)]*\\))?(?:\\s+(?:extends|implements|for|with)\\s+[\\w<>., ]+|\\s*:\\s*[\\w<>., ]+)?\\s*(?:\\{.*|:)$`),
  rule(`^(?:export\\s+)?type\\s+${NAME}(?:<[^>]*>)?\\s*=`),
  /^(?:public|private|protected|static|final)\s+(?:static\s+|final\s+)*[\w<>[\],.]+\s+\w+\s*(?:[=;(]|\{)/u,
  /^(?:int|void|char|float|double|long|bool|boolean|string|String|size_t|auto|unsigned|uint\d*_t|List<\S+|Map<\S+)[*&]*\s+[*&]*\w+(?:\[\w*\])?\s*(?:[=;,(]|$(?<=\)))/u,
  // Databases.
  /^SELECT\s.*(?:\bFROM\b|[,*(]|$)|^(?:INSERT INTO|DELETE FROM|CREATE (?:OR REPLACE )?(?:TEMP\w* |UNIQUE )?(?:TABLE|INDEX|VIEW|DATABASE|FUNCTION|TRIGGER)|ALTER TABLE|DROP (?:TABLE|INDEX|VIEW)|TRUNCATE)\s|^UPDATE\s+\S+\s+SET\b/u,
  /^(?:FROM\s+[\w."]+(?:\s+(?:AS\s+)?\w+)?|WHERE\s+[\w."]+\s*(?:[=<>!]|IN\b|IS\b|LIKE\b).*|(?:LEFT |RIGHT |INNER |OUTER |FULL |CROSS )*JOIN\s+\S+.*|GROUP BY\s+\S.*|ORDER BY\s+\S.*|HAVING\s+\S.*|LIMIT \d+.*|VALUES\s*\(.*)$/u,
  /^select\s+(?:distinct\s+)?(?:\*|[\w.*()]+(?:\s*,\s*[\w.*()]+)+|\w+[._(]\S*)\s+from\s+\S/iu,
  /^select\s+\w+\s+from\s+\w+(?:\s+where\s+\S+\s*(?:[=<>]|in\b|is\b|like\b).*|\s*;)$/iu,
  /^insert\s+into\s+\S+\s*(?:\(|values\b)|^update\s+\S+\s+set\s+\S+\s*=|^delete\s+from\s+\S+(?:\s*;|\s+where\s+\S+\s*[=<>])|^(?:create|alter|drop)\s+table\s+\S+\s*(?:\(|;|add\b|drop\b)/iu,
  // Markup, styles, data.
  /^<\/?[a-z][\w:-]*(?:\s[^<>]*)?>|^<\w[^<>]*\s[\w:@.-]+=[^<]*>|^<(?:!DOCTYPE|!--|\?xml|\?php)|<\/[a-z][\w:-]*>$/iu,
  /^<[a-z][\w:-]*(?:\s+[\w:@.-]+\s*=.*)?$/iu,
  /^(?:[.#*:]?[\w-]|\*|@(?:media|supports|keyframes|font-face|layer)\b)[^{}"'=;?!]*\{(?:[^{}]*:[^{}]*\})?$/u,
  /^(?:--)?[a-z][a-z-]*\s*:\s*[^;:]+;$/u,
  /^["'][\w$ .@/-]+["']\s*:\s*(?:["'[{\d-]|true\b|false\b|null\b)/u,
  /^\{\s*["'\w].*[:}]|^\[\s*(?:[{["'\d].*[\],]|\]),?$/u,
  /^(?:export\s+)?[A-Z][A-Z0-9_]*=\S*/u,
  /^\|.*\|$/u, /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/u,
  /^=\s*(?:[A-Z][A-Z0-9.]*\(|\$?[A-Z]{1,3}\$?\d+\b|\d)/u,
  /^\\(?:[a-zA-Z]+\*?(?:\[[^\]]*\])?\{|\[|\(|item\b|hline\b|maketitle\b|centering\b)|^\$\$|\$\$$/u,
  // Statements that end or open like code.
  rule(`^${NAME}[^\\s(]*\\(.*\\)\\s*(?:[;{:,]|=>.*|\\.${NAME}.*)$`),
  rule(`^${NAME}(?:(?:\\.|->|::)${NAME})*\\((?:[^\\p{L}]|\\)|.*(?:[=[\\]{}"_]|\\w[.(]\\w|,\\S|\\(\\))).*\\)?$`),
  rule(`^(?:await\\s+|return\\s+|new\\s+|raise\\s+|throw\\s+|yield\\s+|print\\s*|defer\\s+|go\\s+)+${NAME}(?:(?:\\.|->|::)${NAME})*\\(.*\\)?[;,]?$`),
  /^(?:return|break|continue|throw|yield|await)\b[^;]*;$/u,
  /^\}?\s*(?:else|finally|do|try)\s*(?:\{|:)$|^\}?\s*(?:else\s+if|catch|elif)\b.*(?:\{|:)$|^except\b[^,]*:$/u,
  /^(?:if|for|foreach|while|switch|catch)\s*\(.*\)\s*(?:\{.*|\S.*;)$/u,
  /^(?:if|while|elif)\s+(?:not\s+)?[\w.]+(?:\(.*\)|\[.*\])?\s*(?:[=!<>]=?|\bin\b|\bis\b|\band\b|\bor\b).*:$/u,
  /^(?:async\s+)?for\s+[\w, ()]+\s+in\s+[\w.]+\s*(?:[([].*)?:/u, /^with\s+\S.*\bas\s+\w+\s*:/u,
  /^(?:if|elif|while)\s+.*:\s*(?:(?:continue|break|pass|return|raise|yield)\b.*|[\w.]+\(.*\)|[\w.[\]]+\s*[-+*/]?=.*)$/u,
  /^(?:print|len|echo|puts|printf|println|alert|assert|require|console\.\w+)\(.*\)$/u,
  /^(?:if|while)\s+[^,.?!]*(?:==|!=|:=|&&|\|\||[<>]=?)[^?!]*\{$|^for\s+[^,.?!]*(?::=|<-|\.\.)[^?!]*\{$/u,
  /^if\s+err\s*!=\s*nil\b|^(?:if|while)\s+\[\[?\s.*\]\]?|^(?:fi|done|esac)$/u,
  /^[)\]}]+\s*(?:[;,.]\S*|=>.*|=.*)$|^\}\s*\w*;?$|^[{}]$/u,
  // Regular expressions.
  /^\/(?:[^/\\\n]|\\.)+\/[dgimsuvy]*[,;]?$(?<=[\\^$*+?()[\]{}|].*)/u,
  /^\^\S.*\$$|^(?=.*(?:\\[dwsbDWSB]|\[\^?[a-zA-Z0-9]-|\(\?[:=!<]).*(?:[*+?]|\{\d))(?!.*\p{L}{2,}\s+\p{L}{2,})\S.*$/u,
];

// Commands people paste without a prompt. "git is hard" is a sentence, so the
// next word has to be a flag, a path or something the program understands.
const COMMAND = /^(?:sudo\s+)?(?:(?:git|npm|npx|yarn|pnpm|bun|pip3?|docker|docker-compose|kubectl|brew|apt|apt-get|cargo|go|systemctl|helm|terraform|gh|aws|gcloud|poetry|uv|conda|dotnet|mvn|gradle)\s+(?:-{1,2}\w|(?:add|apply|bisect|branch|build|checkout|cherry-pick|clone|commit|compose|config|create|delete|deploy|describe|diff|exec|fetch|fmt|get|images|init|install|list|log|login|logs|merge|mod|plan|prune|ps|pull|push|rebase|remote|remove|reset|restart|restore|rm|run|show|start|stash|status|stop|switch|sync|tag|test|uninstall|up|update|upgrade|publish|ci)(?:\s|$))|(?:curl|wget|ssh|scp|rsync|chmod|chown|mkdir|grep|sed|awk|tar|cat|ls|cd|rm|cp|mv|touch|find|kill|ps|echo|export|source|python3?|node|make|tail|head|unzip|ping|dig)\s+(?:-{1,2}\w|[\w.-]*[/~$*"'|]\S*|[\w-]+\.\w{1,5}(?:\s|$)))/u;

const ASSIGNMENT = rule(`^(?:self\\.|this\\.)?(${NAME})((?:\\.${NAME}|\\[[^\\]]*\\])*(?:\\s*,\\s*[\\w.*]+)*)(\\s*)(?:[-+*/%|&^]|//|\\*\\*|:|\\?\\?|<<|>>)?=(?![=>])(\\s*)(\\S.*)?$`);
const MARKS = /=>|===?|!==?|&&|\|\||::|->|<-|[+*/|&-]=|\+\+|:=|\?\.|<<|>>|[{}\\]|\w\(|\)\.|\w\[|;$|\w_\w|\$\w|\w\.\w+\(/gu;
const SMILEYS = /[:;=8xX]['\u2019^]?-?[)(DPpOo3*/|\\]+(?!\w)|<3+|\^_*\^|[)(]{2,}(?=\s|$)/gu;
const COMMENT = /^(?:\/\/|\/\*|\*\/|\*(?=\s|$)|#(?!#)|--(?=\s)|;;|<!--|%(?=\s)|["']{3})/u;

// Typing changes one line at a time, so the others are judged once.
const judge = remembered(judgeLine);
const proseOf = remembered(readProse);

function judgeLine(text: string): Verdict {
  if (/^[\p{L}\p{N}\p{M}\s,.!?'\u2019-]*$/u.test(text)) {
    // Letters and plain punctuation only: a keyword line or a command at most.
    if (/^import\s+[\w.]+(?:\s*,\s*[\w.]+)*(?:\s+as\s+\w+)?$|^from\s+[\w.]+\s+import\s|^package\s+[a-z]\w*$/u.test(text)) return "sure";
    if (/^(?:SELECT|INSERT INTO|DELETE FROM|UPDATE)\s+\w/u.test(text) && !proseOf(text).sentence) return "sure";
    if (/^(?:FROM|WHERE|(?:LEFT |RIGHT |INNER |OUTER |FULL |CROSS )*JOIN|GROUP BY|ORDER BY|HAVING)\s+\w/u.test(text)) return "maybe";
    if (/^(?:fi|done|esac|end|pass|break|continue|return|else|begin)$/u.test(text)) return "maybe";
    if (/^at\s+\S+$/u.test(text) || COMMAND.test(text) && !proseOf(text).sentence) return COMMAND.test(text) ? "sure" : "maybe";
    return /^(?:return|raise|yield|from|import|del|global|assert|and|or|not)\s/u.test(text) && !proseOf(text).sentence ? "maybe" : "prose";
  }
  if (SURE.some((form) => form.test(text))) return "sure";
  const prose = proseOf(text);
  if (COMMAND.test(text) && !prose.sentence) return "sure";
  if (COMMENT.test(text)) return "maybe";
  const assignment = ASSIGNMENT.exec(text);
  if (assignment && !prose.sentence) {
    const [, name, rest, before, after, value = ""] = assignment;
    const wordy = !rest && englishWeight(name.toLowerCase()) > 0 && before && after && /^[\p{L} '\u2019.!?,-]+$/u.test(value);
    return wordy || value === "" ? "maybe" : "sure";
  }
  const marks = text.replace(STRING, "\"\"").replace(SMILEYS, "").match(MARKS)?.length ?? 0;
  if (marks === 0) return /^[\p{P}\p{S}\s]+$/u.test(text) ? "maybe" : /[,([{]$/u.test(text) && !prose.sentence && prose.total < 3 ? "maybe" : "prose";
  if (prose.sentence && prose.known >= marks * 2) return "prose";
  return marks >= 3 && marks * 2 > prose.known ? "sure" : "maybe";
}

// ---- data that shows only across lines ----

const KEYED = /^(?:- )?[A-Za-z_][\w.-]*:(?:\s+(.*))?$/u;
const DATA_VALUE = /^(?:true|false|null|yes|no|~|-?\d[\w.:-]*|["'[{|>&*!].*|\S*[/_@]\S*|[\w-]+(?:\.[\w-]+)+(?::\d+)?)$/u;

/** YAML and similar: lines of `key: value` where the values are data. A list
 * such as "monday: call mom" stays prose. */
function markKeyed(lines: readonly Line[], verdicts: Verdict[]): void {
  for (let first = 0; first < lines.length; first += 1) {
    let last = first;
    let keys = 0;
    let signs = 0;
    for (; last < lines.length; last += 1) {
      const { text, indent } = lines[last];
      const keyed = text.length < 300 ? KEYED.exec(text) : null;
      if (keyed) {
        keys += 1;
        const nested = !keyed[1] && lines[last + 1]?.text !== undefined && lines[last + 1].text !== ""
          && (lines[last + 1].indent > indent || lines[last + 1].text.startsWith("- "));
        if (nested || (keyed[1] && DATA_VALUE.test(keyed[1])) || /[_.]|\w-\w/u.test(text.slice(0, text.indexOf(":")))) signs += 1;
      } else if (!text || !(keys > 0 && (/^- \S+$/u.test(text) || (/^- /u.test(text) && indent > 0) || text.startsWith("# ")))) break;
    }
    if (keys >= 2 && signs * 2 >= keys && signs >= 2) for (let index = first; index < last; index += 1) verdicts[index] = "sure";
    if (keys > 0) first = last - 1;
  }
}

const TAGGED = /^\[(?![xX ]?\])[\w:./ -]{1,30}\]\s+\S/u;

/** The output of tools that begin every line with their name in brackets. */
function markTagged(lines: readonly Line[], verdicts: Verdict[]): void {
  lines.forEach(({ text }, index) => {
    if (TAGGED.test(text) && [index - 1, index + 1].some((at) => TAGGED.test(lines[at]?.text ?? ""))) verdicts[index] = "sure";
  });
}

/** CSV and TSV: lines next to each other with the same number of separators. */
function markTables(lines: readonly Line[], verdicts: Verdict[]): void {
  const shapes = lines.map(({ text }) => {
    const tabs = text.split("\t").length - 1;
    if (tabs > 0) return `t${tabs}`;
    const bars = text.split(" | ").length - 1;
    if (bars > 0) return `b${bars}`;
    const plain = text.replace(/"[^"]*"/gu, "q");
    const tight = plain.match(/[,;](?!\s)/gu)?.length ?? 0;
    if (tight === 1 && !/\s/u.test(plain)) return "p";
    return tight >= 2 && !/[,;]\s/u.test(plain) ? `c${tight}` : "";
  });
  shapes.forEach((shape, index) => {
    if (!shape) return;
    // Two columns are a table from three lines on: "apples,pears" is a list.
    if (shape === "p") {
      if ([-2, -1, 0].some((from) => [0, 1, 2].every((step) => shapes[index + from + step] === "p"))) verdicts[index] = "sure";
      return;
    }
    if (shape === shapes[index - 1] || shape === shapes[index + 1]) verdicts[index] = "sure";
    else if (shape.startsWith("c") && (Number(shape.slice(1)) >= 3 || /\d/u.test(lines[index].text)) && !/\s\S+\s/u.test(lines[index].text)) verdicts[index] = "sure";
  });
}

// Parts with an explicit beginning and end. Whatever stands between is code.
const SPANS: ReadonlyArray<readonly [begin: RegExp, end: RegExp]> = [
  [/^\/\*/u, /\*\//u],
  [/^<!--/u, /-->/u],
  [/^<(?:script|style|pre|svg)\b(?!.*<\/(?:script|style|pre|svg)>)/iu, /<\/(?:script|style|pre|svg)>/iu],
  [/^\\begin\{/u, /\\end\{/u],
  [/^\$\$(?!.*\$\$)/u, /\$\$/u],
  [/^\\\[(?!.*\\\])/u, /\\\]/u],
  [/^Traceback \(most/u, /^[\w.]+(?:Error|Exception|Interrupt|Exit|Warning)\b/u],
];

function markSpans(lines: readonly Line[], verdicts: Verdict[]): void {
  for (let index = 0; index < lines.length; index += 1) {
    const { text } = lines[index];
    const triple = (text.match(/"""|'''/gu)?.length ?? 0) % 2 === 1;
    const span = triple ? undefined : SPANS.find(([begin]) => begin.test(text));
    if (!triple && !span) continue;
    const end = triple ? /"""|'''/u : span![1];
    if (span && end.test(text.slice(2))) { verdicts[index] = "sure"; continue; }
    const close = lines.findIndex((other, at) => at > index && end.test(other.text));
    verdicts[index] = "sure";
    if (close < 0) {
      // LaTeX and scripts are often pasted without their last line.
      if (span && !text.startsWith("/*")) while (lines[index + 1]?.text) verdicts[index += 1] = "sure";
      continue;
    }
    while (index < close) verdicts[index += 1] = "sure";
  }
}

const DIFF_START = /^(?:diff --git |@@ -\d+)/u;
const PROMPT = /^(?:[\w.-]+@[\w.-]+[:\w~/.\- ]*)?[$%] \S|^PS [A-Z]:\\/u;

function markOutput(text: string, lines: readonly Line[], verdicts: Verdict[]): void {
  let mode: "diff" | "shell" | null = null;
  lines.forEach((current, index) => {
    if (DIFF_START.test(current.text)) mode = "diff";
    else if (PROMPT.test(current.text) && verdicts[index] === "sure") mode = "shell";
    else if (mode === "diff") {
      if (/[-+ @\\]/u.test(text.charAt(current.start)) || /^(?:index|---|\+\+\+|new file|deleted file|similarity|rename)/u.test(current.text)) verdicts[index] = "sure";
      else mode = null;
    } else if (mode === "shell") {
      // The answer of a program ends at an empty line or where a person speaks.
      if (!current.text || spokenSentence(current.text)) mode = null;
      else verdicts[index] = "sure";
    }
  });
}

/** A line a person would say, not a program: a sentence with "I", "you", "it"
 * or a question. */
function spokenSentence(text: string): boolean {
  return proseOf(text).sentence && (/\b(?:I|we|you|he|she|it|my|our|this|that|please|thanks)\b/iu.test(text) || text.endsWith("?")) && !/^[a-z]+:/u.test(text);
}

// ---- blocks ----

/** Whether a line beside code is a sentence of its own. */
function standsAlone({ text, indent }: Line): boolean {
  if (indent > 1 || COMMENT.test(text)) return false;
  const { sentence, known, total } = proseOf(text);
  if (sentence) return true;
  const plain = /^\p{L}[\p{L}\p{M}\p{N}\s,.!?:;'\u2019"()-]*$/u.test(text);
  if (!plain) return false;
  // "Thanks!", "Works for me", or a line in another alphabet.
  return /[^\u0000-\u024f\u2010-\u2027]/u.test(text) || (known * 2 >= total && total > 0 && (/^\p{Lu}/u.test(text) || /[.!?:]$/u.test(text) || total >= 3));
}

function joinBlocks(lines: readonly Line[], verdicts: Verdict[]): void {
  // Several maybes in a row that are not comments are code as well.
  for (let index = 0; index < lines.length; index += 1) {
    let end = index;
    while (end < lines.length && verdicts[end] === "maybe" && !COMMENT.test(lines[end].text) && /[\p{L}\p{N}]/u.test(lines[end].text)) end += 1;
    if (end - index >= 3) verdicts.fill("sure", index, end);
    index = Math.max(index, end);
  }
  const absorb = (step: 1 | -1) => {
    let inside = false;
    let indent = 0;
    let blanks = 0;
    for (let index = step === 1 ? 0 : lines.length - 1; index >= 0 && index < lines.length; index += step) {
      const current = lines[index];
      if (!current.text) { blanks += 1; continue; }
      if (verdicts[index] === "sure") {
        inside = true;
        indent = current.indent;
      } else if (inside) {
        // A comment, a bracket or an indented line belongs to the code it
        // touches; across an empty line only an indented one does.
        const belongs = blanks === 0
          ? verdicts[index] === "maybe" || !standsAlone(current)
          : blanks <= 2 && current.indent >= 2 && (step === 1 || indent > 0) && !/^[-*\u2022]\s/u.test(current.text);
        if (belongs) verdicts[index] = "sure";
        else inside = false;
      }
      blanks = 0;
    }
  };
  absorb(1);
  absorb(-1);
}

// ---- other people's words ----

const ADDRESS = /<[^\s<>@]+@[^\s<>@]+>/u;

/** "On ... wrote:", or the same line in another language with an address. */
function isAttribution(text: string): boolean {
  if (!text.endsWith(":") || text.length > 400) return false;
  const line = text.replace(/^>\s*/u, "");
  if (/^On\b/u.test(line) && /\bwrote:$/u.test(line)) return /\d{4}|\d:\d\d/u.test(line) || ADDRESS.test(line);
  return ADDRESS.test(line) && /\d/u.test(line.slice(0, line.search(ADDRESS)));
}

const FORWARDED = /^(?:-{3,}\s*(?:Original Message|Forwarded message|Original Appointment)\s*-{3,}|Begin forwarded message:|_{20,})$/iu;
const HEADER = /^\*?(?:From|Sent|Date|To|Cc|Subject|Reply-To)\s*:\*?\s*\S/u;

function quotedLines(lines: readonly Line[]): boolean[] {
  const quoted = lines.map(({ text }) => /^(?:>|&gt;)(?!>>)/u.test(text) && !/^>\S{0,2}<|^>[_.:]/u.test(text));
  for (let index = 0; index < lines.length; index += 1) {
    const { text } = lines[index];
    if (quoted[index] || !text) continue;
    // Mail programs break a long "On ... wrote:" line in two.
    const joined = /^On\b/u.test(text) && !isAttribution(text) && lines[index + 1]?.text ? `${text} ${lines[index + 1].text}` : text;
    const attribution = isAttribution(joined);
    const headers = /^\*?From\s*:/u.test(text)
      && [1, 2, 3, 4].filter((step) => HEADER.test(lines[index + step]?.text ?? "")).length >= 2
      && [1, 2, 3, 4].some((step) => /^\*?(?:Sent|Subject)\s*:/u.test(lines[index + step]?.text ?? ""));
    if (!attribution && !headers && !FORWARDED.test(text)) continue;
    if (attribution) {
      const from = joined === text ? index : index + 1;
      quoted.fill(true, index, from + 1);
      // An answer written below or between quoted lines is the person's own.
      const next = lines.findIndex(({ text: other }, at) => at > from && other !== "");
      if (next >= 0 && quoted[next]) { index = from; continue; }
    }
    quoted.fill(true, index);
    break;
  }
  return quoted;
}

const FENCE = /^(`{3,}|~{3,})(.*)$/u;

/** The lines of `text` that hold code, data, logs or quoted words, whole and
 * with their indentation, joined where they touch. */
export function foreignBlocks(text: string): TextRange[] {
  const lines = splitLines(text);
  const verdicts: Verdict[] = lines.map(({ text: content }) => content ? judge(content) : "prose");
  if (lines.length > 1) {
    markKeyed(lines, verdicts);
    markTables(lines, verdicts);
    markTagged(lines, verdicts);
    markOutput(text, lines, verdicts);
  }
  markSpans(lines, verdicts);
  let fence: string | null = null;
  const fenced = lines.map(({ text: content }) => {
    const [, marker = "", info = ""] = FENCE.exec(content) ?? [];
    if (fence) {
      if (marker[0] === fence[0] && marker.length >= fence.length && !info.trim()) fence = null;
      return true;
    }
    if (!marker || (marker[0] === "`" && info.includes("`"))) return false;
    fence = marker;
    return true;
  });
  // Quotes and fences have clear edges. They pull no line next to them along.
  const quoted = quotedLines(lines);
  const outside = lines.map((current, index) => quoted[index] || fenced[index] ? { ...current, text: "" } : current);
  outside.forEach(({ text: content }, index) => { if (!content) verdicts[index] = "prose"; });
  if (verdicts.some((verdict) => verdict !== "prose")) joinBlocks(outside, verdicts);

  const ranges: TextRange[] = [];
  lines.forEach(({ start, end }, index) => {
    if (verdicts[index] !== "sure" && !quoted[index] && !fenced[index]) return;
    const previous = ranges[ranges.length - 1];
    if (previous && index > 0 && previous.end === lines[index - 1].end) previous.end = end;
    else ranges.push({ start, end });
  });
  return ranges;
}

// Things inside a sentence that are not words of it. No fix may change them.
const INLINE = new RegExp([
  "(?<!`)(`{1,3})(?!`)[^\\n]*?[^`\\n]\\1(?!`)",
  "\\b[a-z][a-z0-9+.-]{1,20}://[^\\s<>\"]+[^\\s<>\"'.,;:!?)\\]}]",
  "\\bwww\\.[^\\s<>\"]+[^\\s<>\"'.,;:!?)\\]}]",
  "(?<![\\w.+-])[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+",
  "</?[a-zA-Z][\\w:-]*(?:\\s[^<>\\n]*)?>|&(?:[a-z]{2,8}|#\\d{2,5});",
  "\\$\\{[^}\\n]*\\}|\\{\\{[^}\\n]*\\}\\}|%[sd]\\b",
  "\\$(?=[^$\\n]*[\\\\^_=])[^$\\n]+\\$|\\\\[a-zA-Z]+\\{[^}\\n]*\\}",
  "(?<![\\w/])(?:~|\\.{1,2})?/[\\w.@-]+(?:/[\\w.@-]+)+/?|(?<![\\w\\\\])[A-Z]:\\\\[^\\s]+",
  "(?<![\\w/.@-])[\\w.@-]+(?:/[\\w.@-]+)+\\.[a-z]\\w{0,4}\\b",
  "(?<!\\S)/[a-z][\\w-]*(?![\\w/])",
  "(?<![\\w&/])#[\\p{L}\\p{N}_]+|(?<![\\w.])@[\\w.-]*\\w(?:/[\\w.-]+)?",
  "(?<![\\w$.])[\\w$]+(?:\\.[\\w$]+)*\\(\\)",
  "(?<![\\w$.])(?=[\\w$.]*(?:\\w[._]\\w|[a-z][A-Z]))[\\w$.]+\\([^()\\n]{0,80}\\)",
  "(?<![\\p{L}\\p{N}_])[\\p{L}\\p{N}]+(?:_[\\p{L}\\p{N}]+)+\\b",
  "(?<![\\w.-])(?:[\\w-]+\\.){1,8}(?:com|org|net|io|dev|app|ai|co|edu|gov|li|js|mjs|cjs|jsx|ts|tsx|py|rb|rs|java|kt|swift|cpp|cs|php|html|css|scss|json|ya?ml|toml|ini|xml|csv|tsv|md|txt|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|svg|webp|mp[34]|zip|tar|gz|exe|dmg|log|sql|sh|env)\\b",
  "\\bv\\d+(?:\\.\\d+)*\\b|\\b\\d+\\.\\d+\\.\\d+[\\w.-]*",
  "\\b[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\\b|\\b(?=[a-f]*\\d)(?=\\d*[a-f])[0-9a-f]{7,64}\\b|\\b[\\p{L}_]+-\\d{3,}\\b",
  "(?<![\\w-])[A-Za-z0-9+/=_-]{40,}",
].join("|"), "gu");

/** Inline code, links, addresses, names and ids inside `text`, in order. */
export const inlineItems = remembered((text: string): readonly TextRange[] => {
  if (!/[^\p{L}\p{N}\s,!?'"\u2019]/u.test(text) && !/\d[a-f]|[a-f]\d|\S{40}|v\d/u.test(text)) return [];
  return Array.from(text.matchAll(INLINE), (match) => ({ start: match.index, end: match.index + match[0].length }));
});
