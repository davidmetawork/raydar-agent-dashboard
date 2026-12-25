// The New Year line for automatic messages to clients and candidates.
//
// David, 2026-12-24: an automatic message that goes out on New Year's Eve says
// "Happy New Year's Eve!", one that goes out on New Year's Day says "Happy New
// Year's Day!", every other day is business as usual. He named this New Year,
// so the two dates are written out: next year needs his word again.
//
// The day is Los Angeles time at the moment of SENDING. Callers put the line on
// the copy that goes on the wire, never on the stored text: a message written on
// December 30 and sent on the 31st carries it, one written on the 31st and sent
// on January 2 does not.
//
// Copied from the raydar repo, src/interviews/holiday-line.mjs. Change it there first.

const LINES = Object.freeze({
  '2026-12-31': "Happy New Year's Eve!",
  '2027-01-01': "Happy New Year's Day!",
});

const PACIFIC_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

/** The line for this moment, or null on every other day (and for an unusable time). */
export function holidayLine(now = new Date()) {
  const at = new Date(now);
  return Number.isFinite(at.getTime()) ? LINES[PACIFIC_DAY.format(at)] ?? null : null;
}

// "Hey Sam," / "Hi Sam," as the whole first line.
const GREETING = "(?:Hey|Hi|Hello)\\b[^<>\\n]{0,80},[ \\t]*";
const TEXT_GREETING = new RegExp(`^(\\s*${GREETING})(\\r?\\n(?:[ \\t]*\\r?\\n)*)`, 'i');
// The greeting as a paragraph of its own, with any wrapper tags before it.
const HTML_BLOCK = new RegExp(
  `^((?:\\s|<(?:div|body|html)\\b[^>]*>)*)(<(p|div)\\b[^>]*>)${GREETING}</\\3>(\\s*(?:<div\\b[^>]*>\\s*<br\\s*/?>\\s*</div>\\s*)?)`, 'i',
);
// The greeting as bare text followed by line breaks.
const HTML_BARE = new RegExp(`^((?:\\s|<(?:div|p|body|html)\\b[^>]*>)*${GREETING})((?:<br\\s*/?>\\s*)+)`, 'i');

function intoHtml(html, line) {
  const block = HTML_BLOCK.exec(html);
  if (block) {
    const [whole, , open, tag, gap] = block;
    return `${whole}${open}${line}</${tag}>${gap}${html.slice(whole.length)}`;
  }
  const bare = HTML_BARE.exec(html);
  if (bare) return `${bare[0]}${line}${bare[2]}${html.slice(bare[0].length)}`;
  return null;
}

/**
 * An email with the line as its own paragraph right after the greeting.
 * -> { text, html, placed }. placed: the line, null when today has none, or
 * 'no_greeting' / 'already_there' when the message is left exactly as it was.
 * Both parts get it or neither does.
 */
export function withHolidayLine({ text, html }, now = new Date()) {
  const line = holidayLine(now);
  if (!line) return { text, html, placed: null };
  if (/happy new year/i.test(`${text ?? ''} ${html ?? ''}`)) return { text, html, placed: 'already_there' };
  const greeting = typeof text === 'string' ? TEXT_GREETING.exec(text) : null;
  const newHtml = html ? intoHtml(String(html), line) : html;
  if (!greeting || (html && newHtml === null)) return { text, html, placed: 'no_greeting' };
  const [whole, , gap] = greeting;
  return { text: `${whole}${line}${gap}${text.slice(whole.length)}`, html: newHtml, placed: line };
}

/** Text read back from a posted message, without the line (either one, once). */
export function withoutHolidayLine(value) {
  return String(value ?? '').replace(/happy new year(?:'|\u2019)s (?:eve|day)!\s*/i, '');
}
