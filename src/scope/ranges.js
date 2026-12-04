// Scan the original source so opening and closing offsets retain their exact spelling.
const TAG_PATTERN = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)([\p{L}\p{N}_:][\p{L}\p{N}\p{M}_.:~-]*)(?=[\t\n\f\r />])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gu;
const ATTRIBUTE_PATTERN = /([^\t\n\f\r "'<>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>=\x60]+)))?|\/$/g;

function getClassNames(attributes) {
    let value;
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes.matchAll(ATTRIBUTE_PATTERN)) {
        if (!name) return null; // A standalone trailing slash is a self-closing tag.
        if (value === undefined && name.toLowerCase() === 'class') {
            value = doubleQuoted ?? singleQuoted ?? unquoted ?? '';
        }
    }
    return value ? value.split(/[\t\n\f\r ]+/) : [];
}

function collectClassScopeRanges(text, scopeTags) {
    const tagsByName = new Map();
    for (const { tagName, className, startTag } of scopeTags) {
        if (!className) continue;
        if (!tagsByName.has(tagName)) tagsByName.set(tagName, { startTags: new Map(), openTags: [] });
        tagsByName.get(tagName).startTags.set(className, startTag);
    }
    if (tagsByName.size === 0) return [];

    const ranges = [];
    for (const match of text.matchAll(TAG_PATTERN)) {
        const [token, closing, name, attributes] = match;
        const matchingTag = tagsByName.get(name?.toLowerCase());
        if (!matchingTag) continue;
        if (closing) {
            if (attributes.trim()) continue;
            const range = matchingTag.openTags.pop();
            if (range) {
                range.bodyEnd = match.index;
                range.end = match.index + token.length;
            }
            continue;
        }

        const classes = getClassNames(attributes);
        if (classes === null) continue;
        const selectedClass = classes.find(className => matchingTag.startTags.has(className));
        const range = selectedClass ? {
            start: match.index,
            bodyStart: match.index + token.length,
            bodyEnd: -1,
            end: -1,
            startTag: matchingTag.startTags.get(selectedClass),
        } : null;
        // Unselected opens still consume their own closing tag.
        matchingTag.openTags.push(range);
        if (range) ranges.push(range);
    }
    return ranges.filter(range => range.end >= 0);
}

function findNextLiteralTag(text, cursor, scopeTags) {
    let next = null;
    for (const { startTag, endTag } of scopeTags) {
        const start = text.indexOf(startTag, cursor);
        if (start >= 0 && (!next || start < next.start)) next = { start, startTag, endTag };
    }
    return next;
}

export function* scanScopeTagRanges(text, scopeTags) {
    const classRanges = collectClassScopeRanges(text, scopeTags);
    const literalTags = scopeTags.filter(tag => !tag.className);
    let classIndex = 0;
    let cursor = 0;
    while (cursor < text.length) {
        while (classRanges[classIndex]?.start < cursor) classIndex++;
        const qualified = classRanges[classIndex];
        const literal = findNextLiteralTag(text, cursor, literalTags);
        if (qualified && (!literal || qualified.start < literal.start)) {
            yield qualified;
            cursor = qualified.end;
            continue;
        }
        if (!literal) break;

        const { start, startTag, endTag } = literal;
        const bodyStart = start + startTag.length;
        const bodyEnd = text.indexOf(endTag, bodyStart);
        const end = bodyEnd >= 0 ? bodyEnd + endTag.length : -1;
        yield { start, bodyStart, bodyEnd, end, startTag };
        cursor = end >= 0 ? end : bodyStart;
    }
}
