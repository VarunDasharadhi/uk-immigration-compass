/** @jest-environment node */
import { htmlToPlainText } from './govukText.js';

test('html_to_plain_text_decodes_entities_breaks_blocks_and_drops_script', () => {
  const html =
    '<script>ignore()</script><style>.x{}</style><h2>Title &amp; more</h2><p>First&nbsp;line &#163;5 &#x20ac;6.</p><ul><li>One</li><li>Two</li></ul><br><p>Last</p>';
  const text = htmlToPlainText(html);
  expect(text).toContain('Title & more');
  expect(text).toContain('First line \u00a35 \u20ac6.');
  expect(text).toContain('One\nTwo');
  expect(text).not.toContain('ignore');
  expect(text).not.toContain('.x{}');
  expect(text).toContain('Last');
});
