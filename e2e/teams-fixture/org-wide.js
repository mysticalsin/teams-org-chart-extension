/**
 * A start card with MANY direct reports, for the virtualized-list run: the CTO (same e-mail as the
 * small org, so SEED still works) with 13 direct reports, none of whom manages anybody. With only
 * 4 rows in the DOM at a time, 9 of the 13 buttons do not exist until their row is scrolled to.
 */
import { PEOPLE } from './org.js';

const HELENA = PEOPLE[0];
const names = [
  ['Adriana', 'Alves'], ['Bernardo', 'Batista'], ['Carolina', 'Cunha'], ['Davi', 'Dias'], ['Eduarda', 'Esteves'],
  ['Fabio', 'Freitas'], ['Gabriela', 'Garcia'], ['Henrique', 'Homem'], ['Isadora', 'Ibrahim'], ['Joaquim', 'Jardim'],
  ['Karina', 'Klein'], ['Leonardo', 'Lacerda'], ['Mariana', 'Machado'],
];

export const WIDE_PEOPLE = [
  HELENA,
  ...names.map(([first, last], i) => ({
    first,
    last,
    email: `${first.toLowerCase()}.${last.toLowerCase()}@contoso.com`,
    title: `Analyst ${i + 1}`,
    dept: 'Operations',
    phone: `+55 11 5550-04${String(i + 1).padStart(2, '0')}`,
    manager: HELENA.email,
    office: 'Sao Paulo',
  })),
];
