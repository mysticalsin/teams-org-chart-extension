import test from 'node:test';
import assert from 'node:assert/strict';
import { anonymize, namesInGraph } from '../src/diagnostic-report.js';

// The application's log has people's names. Before it leaves the machine for
// someone to help with troubleshooting, the names have to leave it first.
const graph = {
  people: {
    'braga, helena': { displayName: 'Braga, Helena', email: 'helena@example.com' },
    'duarte, camila': { displayName: 'Duarte, Camila' },
  },
};

test('names come from the graph, from the longest to the shortest', () => {
  const names = namesInGraph(graph);
  assert.ok(names.includes('Braga, Helena'));
  assert.ok(names.includes('braga, helena'));
  // The order matters: replacing "Braga" before "Braga, Helena" would leave the
  // first name behind in the file.
  const lengths = names.map((n) => n.length);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
});

test("a person's name becomes a pseudonym in the text", () => {
  const { text } = anonymize('opening the profile of Braga, Helena', namesInGraph(graph));
  assert.ok(!text.includes('Helena'), text);
  assert.match(text, /«person \d+»/);
});

test('the same person always gets the same pseudonym', () => {
  const { text } = anonymize(
    'opening Braga, Helena\nbutton of Braga, Helena disappeared\nopening Duarte, Camila',
    namesInGraph(graph),
  );
  const [lineA, lineB, lineC] = text.split('\n');
  const pseudonym = (l) => l.match(/«person \d+»/)[0];
  assert.equal(pseudonym(lineA), pseudonym(lineB));
  assert.notEqual(pseudonym(lineA), pseudonym(lineC));
});

// Safety net: a mistyped e-mail never got into the graph, so it is not in the
// list of names -- and it would stay readable in the file that gets sent.
test('an e-mail outside the graph is swapped too, but the domain stays', () => {
  const { text } = anonymize('opening the chat of john.wrong@contoso.com', []);
  assert.ok(!text.includes('john.wrong'));
  assert.match(text, /«address \d+»@contoso\.com/);
  assert.ok(text.includes('@contoso.com'), 'the domain helps and identifies no one');
});

test('what is not a name stays readable', () => {
  const line = '[14:02:11] click on [data-tid="chat-title-avatar"] did not open the card';
  assert.equal(anonymize(line, namesInGraph(graph)).text, line);
});

test('text with no name at all is not changed', () => {
  const { text, replacements } = anonymize('server up at http://localhost:4173', namesInGraph(graph));
  assert.equal(replacements, 0);
  assert.equal(text, 'server up at http://localhost:4173');
});
