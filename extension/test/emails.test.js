/**
 * Name-to-address consistency (pickEmail, isSamePerson) against the shapes real
 * tenants use, and the counts-only diagnostics (explainEmails).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickEmail, isSamePerson, isSameFocus, explainEmails, chooseEmail } from '../core/scrape.js';

const picks = (name, local) => pickEmail(name, [`${local}@contoso.com`]) !== undefined;

test('accents, two surnames and "SURNAME Firstname" order all match the usual local parts', { timeout: 10000 }, () => {
  const name = 'GONÇALVES MARTÍNEZ Firstnamê';
  for (const local of ['fgoncalves', 'firstname.goncalves', 'f.goncalves-martinez', 'goncalves', 'martinez.firstname', 'firstnamegoncalves']) {
    assert.ok(picks(name, local), local);
  }
  assert.ok(picks('Nunes, Rafael', 'rafael.nunes'));
  assert.ok(picks('José Ángel Müller', 'jmuller'));
});

test('letters that NFD does not decompose (đ, ø, ł, ß) still match their plain address', { timeout: 10000 }, () => {
  assert.ok(picks('Đặng Văn Minh', 'dang.minh'));
  assert.ok(picks('Søren Brøndum', 'soren.brondum'));
  assert.ok(picks('Paweł Wójcik', 'pawel.wojcik'));
  assert.ok(picks('Strauß Hans', 'hstrauss'));
});

test('a name made only of short words still matches', { timeout: 10000 }, () => {
  assert.ok(picks('Li Wu', 'li.wu'));
  assert.ok(picks('Ng Bo', 'ng.bo'));
});

test('an address that does not resemble the name, or somebody else\'s, is still rejected', { timeout: 10000 }, () => {
  assert.equal(pickEmail('Nunes, Rafael', ['me.crawler@contoso.com']), undefined);
  assert.equal(pickEmail('Li Wu', ['helena.braga@contoso.com']), undefined);
  assert.equal(pickEmail('Nunes, Rafael', ['me.crawler@contoso.com', 'rafael.nunes@contoso.com']), 'rafael.nunes@contoso.com');
});

test('isSamePerson folds accents and word order, and still tells namesakes with a middle name apart', { timeout: 10000 }, () => {
  assert.equal(isSamePerson('GONÇALVES MARTÍNEZ Firstnamê', 'Firstnamê Gonçalves Martínez'), true);
  assert.equal(isSamePerson('Đặng Văn Minh', 'Minh Dang Van'), true);
  assert.equal(isSamePerson('Costa, Pablo', 'Costa, Antonio Pablo'), false);
});

test('explainEmails prints counts and a reason code, never an address', { timeout: 10000 }, () => {
  const mismatch = explainEmails('Nunes, Rafael', ['a.b@contoso.com', 'c.d@contoso.com']);
  assert.equal(mismatch.line, 'card e-mails seen: 2, rejected: 2 (reason: local part does not match the name)');
  assert.equal(explainEmails('Nunes, Rafael', []).line, 'card e-mails seen: 0, rejected: 0 (reason: none visible)');
  const own = explainEmails('Nunes, Rafael', ['Me.Crawler@contoso.com'], { own: ['me.crawler@contoso.com'] });
  assert.equal(own.line, 'card e-mails seen: 1, rejected: 1 (reason: belongs to the signed-in user)');
  const ok = explainEmails('Nunes, Rafael', ['me@contoso.com', 'rafael.nunes@contoso.com']);
  assert.equal(ok.line, 'card e-mails seen: 2, rejected: 1');
  for (const r of [mismatch, own, ok]) assert.doesNotMatch(r.line, /@|contoso/);
});

/* --- A: a labelled value inside the card is authoritative --- */

const ME = 'me.crawler@contoso.com';

test('a labelled e-mail is taken even when its local part does not resemble the name', { timeout: 10000 }, () => {
  const details = { scope: 'card', emails: ['zeca@contoso.com'], labeledEmails: ['zeca@contoso.com'] };
  assert.deepEqual(chooseEmail('Nunes, Rafael', details), { email: 'zeca@contoso.com', source: 'label' });
  assert.equal(pickEmail('Nunes, Rafael', details.emails), undefined, 'the old rule alone would have refused it');
});

test('the real tenant card: the labelled Email beats the signed-in user\'s address that is also on the page', { timeout: 10000 }, () => {
  const details = {
    scope: 'card',
    emails: [ME, 'zeca@contoso.com'], // the decoy comes FIRST
    labeledEmails: ['zeca@contoso.com'],
  };
  assert.equal(chooseEmail('Nunes, Rafael', details, { own: [ME] }).email, 'zeca@contoso.com');
  assert.equal(chooseEmail('Nunes, Rafael', details).email, 'zeca@contoso.com', 'even when the user is not known');
  const why = explainEmails('Nunes, Rafael', details, { own: [ME] });
  assert.equal(why.line, 'card e-mails seen: 2, rejected: 1 (taken from the e-mail label)');
});

test('the signed-in user\'s address is never taken for somebody else, even under a label', { timeout: 10000 }, () => {
  const details = { scope: 'card', emails: [ME], labeledEmails: [ME] };
  assert.equal(chooseEmail('Nunes, Rafael', details, { own: [ME] }).email, undefined);
  assert.equal(explainEmails('Nunes, Rafael', details, { own: [ME] }).reason, 'belongs to the signed-in user');
  // ...but on the user's own card it is theirs.
  assert.equal(chooseEmail('Crawler, Me', details, { own: [ME] }).email, ME);
});

test('loose addresses are only a fallback and never override a labelled one', { timeout: 10000 }, () => {
  const loose = { scope: 'card', emails: ['rafael.nunes@contoso.com'], labeledEmails: [] };
  assert.deepEqual(chooseEmail('Nunes, Rafael', loose), { email: 'rafael.nunes@contoso.com', source: 'name' });
  const both = { scope: 'card', emails: ['rafael.nunes@contoso.com', 'zeca@contoso.com'], labeledEmails: ['zeca@contoso.com'] };
  assert.equal(chooseEmail('Nunes, Rafael', both).email, 'zeca@contoso.com');
  assert.equal(chooseEmail('Nunes, Rafael', { scope: 'card', emails: ['x@contoso.com'], labeledEmails: [] }).email, undefined);
});

test('when the card itself was not identified (document scope) a label alone is not enough unless it is the only one', { timeout: 10000 }, () => {
  const wide = (labeled, emails) => ({ scope: 'document', emails, labeledEmails: [], labeledEmailsAnywhere: labeled });
  assert.equal(chooseEmail('Nunes, Rafael', wide(['zeca@contoso.com'], ['zeca@contoso.com', 'other@contoso.com'])).email, 'zeca@contoso.com');
  assert.equal(
    chooseEmail('Nunes, Rafael', wide(['a@contoso.com', 'b@contoso.com'], ['a@contoso.com', 'b@contoso.com'])).email,
    undefined,
    'two labelled, neither resembling the name: ambiguous',
  );
  assert.equal(chooseEmail('Nunes, Rafael', wide(['a@contoso.com', 'rafael.nunes@contoso.com'], [])).email, 'rafael.nunes@contoso.com');
});

/* --- is the card on screen who we aimed at? (tolerant) vs who owns the data (strict) --- */

test('isSameFocus: accents, order, hyphens, particles and one surname fewer all still match', { timeout: 10000 }, () => {
  assert.equal(isSameFocus('Cahê Nunes', 'NUNES Cahe'), true, 'accent + order + case');
  assert.equal(isSameFocus('GONÇALVES BRAGA Helenê', 'Helene Goncalves Braga'), true);
  assert.equal(isSameFocus('Gonçalves, Helenê', 'Gonçalves Braga, Helenê'), true, 'the list drops the second surname');
  assert.equal(isSameFocus('Pacheco-Lima, Cahê', 'Cahê Pacheco Lima'), true, 'hyphenated surname');
  assert.equal(isSameFocus('Maria dos Santos', 'Maria Santos'), true, 'particle on one side only');
  assert.equal(isSameFocus('Jan van der Berg', 'Jan Berg'), true);
  assert.equal(isSameFocus('Ana de Souza', 'Ana Souza'), true, 'two-letter particle');
  assert.equal(isSameFocus('  Maria   SANTOS ', 'maria santos'), true, 'whitespace and case');
});

test('isSameFocus still tells different people apart', { timeout: 10000 }, () => {
  assert.equal(isSameFocus('Nunes, Rafael', 'Braga, Helena'), false);
  assert.equal(isSameFocus('Silva, Joao', 'Silva, Maria'), false);
  assert.equal(isSameFocus('Rafael', 'Rafael Nunes'), false, 'one shared word is not enough');
});

test('isSamePerson (data attribution) stays strict, but now ignores particles and two-letter words alike', { timeout: 10000 }, () => {
  assert.equal(isSamePerson('Costa, Pablo', 'Costa, Antonio Pablo'), false, 'a middle name on one side is NOT the same person');
  assert.equal(isSamePerson('Maria dos Santos', 'Maria Santos'), true);
  assert.equal(isSamePerson('Gonçalves, Helenê', 'Gonçalves Braga, Helenê'), false);
});
