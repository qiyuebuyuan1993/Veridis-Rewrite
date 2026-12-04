import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectAiMatches } from '../src/aiRewrite/matching.js';
import { collectScopeRanges } from '../src/aiRewrite/planning.js';
import {
    applyScopedCompiledReplacementsWithTrackedRanges,
    compileProcessors,
    countScopedProcessorMatches,
} from '../src/rules/engine.js';
import { normalizeOptionalXmlTagNameInput, normalizeScopeTagList, parseScopeTagInput } from '../src/scope/model.js';

const selector = '<div class="fate-body">';
const subRule = { enabled: true, mode: 'text', targets: ['old'], replacements: ['new text'] };
const { dataProcessors } = compileProcessors([{ subRules: [subRule] }]);
const settingsFor = (scopeTagMode, startTag = selector) => ({
    scopeTagMode,
    scopeTags: [{ id: 'scope-test', startTag, enabled: true }],
    rules: [{ subRules: [{ ...subRule, rewriteMode: 'ai' }] }],
});

const unrelated = "<div class='fate-body-other' title='class=\"fate-body\"'>other old</div>";
const opening = '<div title="value > value </div>" class="wide fate-body">';
const body = 'first old<div class="other">nested old</div><!-- </div> -->last old';
const second = '<DIV\n id="second" CLASS=fate-body>second old</DIV >';
const source = [unrelated, opening + body + '</div>', second, '<div>plain old</div>'].join('\n');

test('scope editor accepts and retains a class-qualified tag through settings normalization', () => {
    const parsed = parseScopeTagInput("<div class='fate-body'>//正文", { allowClass: true });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.startTag, selector);
    assert.equal(parsed.value.endTag, '</div>');
    assert.equal(parsed.value.label, '正文');

    const [qualified, plain] = normalizeScopeTagList([
        { id: 'qualified', ...parsed.value },
        { id: 'duplicate', startTag: selector },
        { id: 'plain', startTag: '<div>' },
    ]);
    assert.equal(plain.startTag, '<div>');
    assert.equal(qualified.startTag, selector);
    assert.deepEqual(normalizeScopeTagList(JSON.parse(JSON.stringify([qualified, plain]))), [qualified, plain]);
    assert.equal(normalizeOptionalXmlTagNameInput(selector, 'content'), 'content');
    assert.equal(parseScopeTagInput('<div id="fate-body">', { allowClass: true }).ok, false);
});

test('program scope isolates matching classes and pairs nested divs in both modes', () => {
    const tracked = source.indexOf('plain old');
    const trackedRanges = [{ start: tracked, end: tracked + 'plain'.length }];
    const cleanse = settingsFor('cleanse-inside');
    const protect = settingsFor('protect');
    assert.equal(countScopedProcessorMatches(source, dataProcessors, cleanse), 4);
    assert.equal(countScopedProcessorMatches(source, dataProcessors, protect), 2);
    const inside = applyScopedCompiledReplacementsWithTrackedRanges(source, dataProcessors, cleanse, trackedRanges);
    const outside = applyScopedCompiledReplacementsWithTrackedRanges(source, dataProcessors, protect, trackedRanges);
    assert.equal(inside.text, source.replace(body, body.replaceAll('old', 'new text')).replace('second old', 'second new text'));
    assert.equal(outside.text, source.replace('other old', 'other new text').replace('plain old', 'plain new text'));
    for (const result of [inside, outside]) {
        assert.equal(result.valid, true);
        assert.equal(result.ranges[0].start, result.text.indexOf('plain'));
        assert.equal(result.text.slice(result.ranges[0].start, result.ranges[0].end), 'plain');
    }
});

test('AI matching uses the same complete class ranges within its XML scope', () => {
    const message = '<content>' + source + '</content>' + selector + 'outside XML old</div>';
    const ai = { xmlScopeTag: 'content' };
    const cleanse = settingsFor('cleanse-inside');
    const protect = settingsFor('protect');
    assert.deepEqual(collectScopeRanges(source, cleanse).map(r => source.slice(r.bodyStart, r.bodyEnd)), [body, 'second old']);
    const startsFor = (tokens) => tokens.map(token => message.indexOf(token) + token.indexOf('old'));
    assert.deepEqual(collectAiMatches(message, cleanse, ai).map(match => match.start),
        startsFor(['first old', 'nested old', 'last old', 'second old']));
    assert.deepEqual(collectAiMatches(message, protect, ai).map(match => match.start),
        startsFor(['other old', 'plain old']));
});

test('class scopes need a real closing tag; legacy literal scopes still work', () => {
    const incomplete = selector + '<div class="other" />old';
    assert.deepEqual(collectScopeRanges(incomplete, settingsFor('cleanse-inside')), []);
    assert.equal(countScopedProcessorMatches(incomplete, dataProcessors, settingsFor('cleanse-inside')), 0);
    const complete = incomplete + '</div>';
    assert.equal(countScopedProcessorMatches(complete, dataProcessors, settingsFor('cleanse-inside')), 1);
    assert.equal(countScopedProcessorMatches(source, dataProcessors, settingsFor('cleanse-inside', '<div>')), 1);
});
