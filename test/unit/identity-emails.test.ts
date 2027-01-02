import assert from 'node:assert/strict';
import { test } from 'node:test';
import { passwordCodeMail, signupCodeMail, staffLinkMail } from '../../src/modules/identity/emails.ts';

test('the three emails share the Milagros green layout and keep a plain text version', () => {
  const link = 'https://portal.example/choose#t=abc';
  const mails = [signupCodeMail('482915', 5), passwordCodeMail('482915', 5), staffLinkMail('Sample Staff', link)];
  for (const m of mails) {
    assert.match(m.html, /bgcolor="#347800"/);
    assert.match(m.html, /Please do not reply/);
    assert.doesNotMatch(m.text, /<[a-z]/);
  }
  for (const m of mails.slice(0, 2)) {
    assert.match(m.subject, /^482915 is your Milagros/);
    assert.match(m.html, />482915</);
    assert.match(m.html, /<b>5 minutes<\/b>/);
    assert.match(m.text, /482915[\s\S]*5 minutes/);
  }
  assert.ok(mails[2]!.html.includes(`href="${link}"`));
  assert.ok(mails[2]!.text.includes(link));
});

test('a name or link cannot add its own HTML to the email', () => {
  const { html } = staffLinkMail('<img src=x> & "Co"', 'https://portal.example/?a=1&b="><script>');
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /&lt;img src=x&gt; &amp; &quot;Co&quot;/);
});
