// Copied from legacy/test/extract.test.js, retargeted at extension/core. Only import paths changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractOrgData, toPerson } from '../../core/extract.js';

const check = (records, context, expected) => {
  const { people, relations } = extractOrgData(records, context);
  assert.equal(people.size, expected.people, 'people recognized');
  assert.equal(relations.length, expected.relations, 'hierarchy relations');
  return { people, relations };
};

test('the directReports URL defines the relation', () => {
  const { relations } = check(
    [{
      url: 'https://graph.microsoft.com/v1.0/users/rafael.nunes@contoso.com/directReports',
      body: {
        value: [
          { id: 'g1', displayName: 'Bruno Tavares', mail: 'bruno.tavares@contoso.com', jobTitle: 'Eng Senior' },
          { id: 'g2', displayName: 'Larissa Menezes', mail: 'larissa.menezes@contoso.com', jobTitle: 'Eng' },
        ],
      },
    }],
    {},
    { people: 2, relations: 2 },
  );

  assert.ok(relations.every((r) => r.managerKey === 'rafael.nunes@contoso.com'));
});

test('the manager URL reverses the direction of the relation', () => {
  const { relations } = check(
    [{
      url: 'https://graph.microsoft.com/v1.0/users/rafael.nunes@contoso.com/manager',
      body: { id: 'g0', displayName: 'Helena Braga', userPrincipalName: 'helena.braga@contoso.com' },
    }],
    {},
    { people: 1, relations: 1 },
  );

  assert.deepEqual(relations[0], {
    managerKey: 'helena.braga@contoso.com',
    reportKey: 'rafael.nunes@contoso.com',
    source: 'url:manager',
  });
});

test('a nested profile yields manager and direct reports at once', () => {
  check(
    [{
      url: 'https://teams.microsoft.com/api/mt/beta/users/profile',
      body: {
        person: {
          displayName: 'Rafael Nunes',
          mail: 'rafael.nunes@contoso.com',
          jobTitle: 'Manager',
          manager: { displayName: 'Helena Braga', mail: 'helena.braga@contoso.com' },
          directReports: [
            { displayName: 'Bruno Tavares', mail: 'bruno.tavares@contoso.com' },
            { displayName: 'Diego Pacheco', mail: 'diego.pacheco@contoso.com' },
          ],
        },
      },
    }],
    {},
    { people: 4, relations: 3 },
  );
});

test('with no hint in the URL, it falls back to the person who was on screen', () => {
  const { relations } = check(
    [{
      url: 'https://substrate.office.com/profileb2/v2.0/orgchart',
      body: { reports: [{ displayName: 'Tatiane Lopes', mail: 'tatiane.lopes@contoso.com' }] },
    }],
    { subjectKey: 'bruno.tavares@contoso.com' },
    { people: 1, relations: 1 },
  );

  assert.equal(relations[0].managerKey, 'bruno.tavares@contoso.com');
});

test('teams and channels are not mistaken for people', () => {
  check(
    [{
      url: 'https://teams.microsoft.com/api/csa/teams',
      body: { value: [{ id: '19:abc', displayName: 'Platform Team', description: 'channel' }] },
    }],
    {},
    { people: 0, relations: 0 },
  );
});

test('the Teams MRI identifies the person even without an e-mail', () => {
  const { people } = check(
    [{
      url: 'https://teams.microsoft.com/api/mt/beta/users/x/directReports',
      body: [{ mri: '8:orgid:1111-2222', displayName: 'Gustavo Lima', jobTitle: 'Intern' }],
    }],
    {},
    { people: 1, relations: 0 },
  );

  assert.equal([...people.values()][0].key, '8:orgid:1111-2222');
});

test('the same person coming from different responses becomes a single record', () => {
  const { people } = check(
    [
      {
        url: 'https://graph.microsoft.com/v1.0/users/a@contoso.com/directReports',
        body: { value: [{ displayName: 'Bruno Tavares', mail: 'bruno.tavares@contoso.com' }] },
      },
      {
        url: 'https://graph.microsoft.com/v1.0/users/bruno.tavares@contoso.com',
        body: { displayName: 'Bruno Tavares', mail: 'bruno.tavares@contoso.com', jobTitle: 'Eng Senior', department: 'Platform' },
      },
    ],
    {},
    { people: 1, relations: 1 },
  );

  const bruno = people.get('bruno.tavares@contoso.com');
  assert.equal(bruno.jobTitle, 'Eng Senior');
  assert.equal(bruno.department, 'Platform');
});

test('toPerson discards objects without a usable identifier', () => {
  assert.equal(toPerson({ displayName: 'Someone' }), undefined);
  assert.equal(toPerson({ displayName: 'Someone', mail: 'a@b.com' }).key, 'a@b.com');
});

test('toPerson keeps a phone and a company when the payload has them', () => {
  const person = toPerson({
    displayName: 'Ada Test',
    mail: 'ada@contoso.test',
    businessPhones: ['+55 11 5550-0101'],
    mobilePhone: '+55 11 9888-0101',
    companyName: 'Contoso',
    officeLocation: 'Sao Paulo',
  });
  assert.equal(person.phone, '+55 11 5550-0101');
  assert.equal(person.company, 'Contoso');
  assert.equal(person.officeLocation, 'Sao Paulo');
  assert.equal(toPerson({ displayName: 'Ada Test', mail: 'ada@contoso.test' }).phone, undefined);
});
