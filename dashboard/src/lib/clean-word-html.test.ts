// Run: node --test --experimental-strip-types src/lib/clean-word-html.test.ts  (from dashboard/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanWordHtml } from './clean-word-html.ts';

test('strips MS Office conditional comments', () => {
  const input = `<!--[if gte mso 9]><xml>junk</xml><![endif]--><p>Hello</p>`;
  assert.equal(cleanWordHtml(input), '<p>Hello</p>');
});

test('removes o:p and other office namespace tags but keeps inner text', () => {
  const input = `<p>Real<o:p></o:p> text</p>`;
  assert.equal(cleanWordHtml(input), '<p>Real text</p>');
});

test('strips style, class, lang and mso attributes from tags', () => {
  const input = `<p class="MsoNormal" style="margin:0in;mso-pagination:none" lang="EN-US">Body</p>`;
  assert.equal(cleanWordHtml(input), '<p>Body</p>');
});

test('drops empty paragraphs left by Word', () => {
  const input = `<p>Keep</p><p>&nbsp;</p><p>  </p>`;
  assert.equal(cleanWordHtml(input), '<p>Keep</p>');
});

test('preserves list and table structure', () => {
  const input = `<ul style="x"><li class="MsoListParagraph">A</li></ul><table border=1><tr><td style="y">C</td></tr></table>`;
  assert.equal(
    cleanWordHtml(input),
    '<ul><li>A</li></ul><table><tr><td>C</td></tr></table>'
  );
});

test('preserves a single space between adjacent inline elements', () => {
  const input = `<p><strong>bold</strong> <em>italic</em></p>`;
  assert.equal(cleanWordHtml(input), '<p><strong>bold</strong> <em>italic</em></p>');
});

test('still strips structural newlines/indentation between block tags', () => {
  const input = `<ul>\n  <li>A</li>\n  <li>B</li>\n</ul>`;
  // With the run-together fix, between-tag whitespace containing a newline/tab
  // collapses to a single space (harmless in the editor) rather than empty string.
  assert.equal(cleanWordHtml(input), '<ul> <li>A</li> <li>B</li> </ul>');
});

test('removes paragraphs that are empty after stripping inline wrappers', () => {
  assert.equal(cleanWordHtml('<p>Keep</p><p><span></span></p><p><o:p></o:p></p>'), '<p>Keep</p>');
});

test('collapses a line-break between inline spans to a single space (no run-together)', () => {
  assert.equal(cleanWordHtml('<p><span>happens</span>\r\n<span>when</span></p>'), '<p>happens when</p>');
});

test('strips a leading bullet glyph + tab from list-style paragraphs', () => {
  assert.equal(cleanWordHtml('<p>•\tPerception fractures</p>'), '<p>Perception fractures</p>');
  assert.equal(cleanWordHtml('<li>\t one</li>'), '<li>one</li>');
});

test('still preserves a real inline word space and clean lists/tables (regression)', () => {
  assert.equal(cleanWordHtml('<p><strong>bold</strong> <em>italic</em></p>'), '<p><strong>bold</strong> <em>italic</em></p>');
  assert.equal(cleanWordHtml('<ul><li>A</li><li>B</li></ul>'), '<ul><li>A</li><li>B</li></ul>');
});

// ── Word paste: spaces held in their own run (mso-spacerun / RTL spans) ──

test('keeps spaces between vowelized Hebrew words that Word puts in separate RTL spans', () => {
  const input = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body lang=EN-US>
<!--StartFragment--><p class=MsoNormal dir=RTL style='text-align:right;direction:rtl;
unicode-bidi:embed'><span lang=HE dir=RTL style='font-family:"David"'>שֶׁהָלְכוּ</span><span
dir=RTL style='font-family:"David"'> </span><span lang=HE dir=RTL style='font-family:"David"'>אֲחֵי</span><span
dir=RTL> </span><span lang=HE dir=RTL>יוֹסֵף</span><span dir=RTL> (</span><span lang=HE
dir=RTL>שפת אמת פרשת מקץ תר״ס</span><span dir=RTL>)</span><o:p></o:p></p><!--EndFragment--></body></html>`;
  // <html>/<body> wrappers are left as-is (TipTap ignores them); the word spaces survive.
  assert.equal(cleanWordHtml(input), '<html><body> <p>שֶׁהָלְכוּ אֲחֵי יוֹסֵף (שפת אמת פרשת מקץ תר״ס)</p></body></html>');
});

test('keeps a non-breaking space held in its own span between Hebrew words', () => {
  const input = `<p dir=RTL><span lang=HE dir=RTL>אֲחֵי</span><span style='mso-spacerun:yes'>\u00a0</span><span lang=HE dir=RTL>יוֹסֵף</span></p>`;
  assert.equal(cleanWordHtml(input), '<p>אֲחֵי\u00a0יוֹסֵף</p>');
});

test('keeps the space after an English period when Word puts it in an mso-spacerun span', () => {
  const input = `<p class=MsoNormal><span style='font-size:12.0pt'>The years of exile.</span><span
style='mso-spacerun:yes'> </span><span style='font-size:12.0pt'>The years of wandering. This
resonates later.</span><o:p></o:p></p>`;
  assert.equal(
    cleanWordHtml(input),
    '<p>The years of exile. The years of wandering. This resonates later.</p>'
  );
});

test('keeps the space between bold and italic runs when it sits in its own span', () => {
  const input = `<p><b><span>Bold words</span></b><span style='mso-spacerun:yes'> </span><i>italic words</i></p>`;
  assert.equal(cleanWordHtml(input), '<p><b>Bold words</b> <i>italic words</i></p>');
});

test('unwraps nested Word list-marker spans and drops the bullet + tab', () => {
  const input = `<p class=MsoListParagraph><span style='mso-list:Ignore'>•<span style='font:7.0pt "Times New Roman"'>\t</span></span>Item one</p>`;
  assert.equal(cleanWordHtml(input), '<p>Item one</p>');
});

test('still drops blank Word paragraphs whose whitespace sits inside inline wrappers', () => {
  const input = `<p>Keep</p><p class=MsoNormal><b><span> </span></b></p><p><span><o:p>&nbsp;</o:p></span></p><p>Next</p>`;
  assert.equal(cleanWordHtml(input), '<p>Keep</p><p>Next</p>');
});
