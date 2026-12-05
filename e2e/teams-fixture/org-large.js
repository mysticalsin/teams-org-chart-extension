/**
 * A larger fictional company for the parallel-tabs run: 30 people, 4 levels (the CTO, 4
 * directors, 11 managers and leads, 14 individual contributors). It keeps the sample cast's
 * Rafael and Camila (the fake Teams lists the "Works with" peers under those two names) and
 * the pair of "Ferraz, Aline" under different managers. Same seed as the small org.
 */
import { PEOPLE } from './org.js';

const p = (first, last, email, title, dept, phone, manager, office = 'Sao Paulo') => ({
  first, last, email, title, dept, phone, manager, office,
});

const HELENA = 'helena.braga@contoso.com';
const [helena, rafael, camila, bruno, larissa, diego, alineSilva, aline, marcos, tatiane, gustavo, renata] = PEOPLE;

let n = 0;
const phone = () => `+55 11 5550-03${String(++n).padStart(2, '0')}`;
const e = (first, last) => `${first.toLowerCase()}.${last.toLowerCase()}@contoso.com`;
const person = (first, last, title, dept, manager) => p(first, last, e(first, last), title, dept, phone(), manager);

const tomas = person('Tomas', 'Rezende', 'Director of Data', 'Data', HELENA);
const patricia = person('Patricia', 'Sousa', 'Director of Security', 'Security', HELENA);
const felipe = person('Felipe', 'Moraes', 'Data Science Manager', 'Data', tomas.email);
const julia = person('Julia', 'Azevedo', 'Analytics Lead', 'Data', tomas.email);
const otavio = person('Otavio', 'Brandao', 'ML Engineer', 'Data', tomas.email);
const sandra = person('Sandra', 'Teixeira', 'Security Manager', 'Security', patricia.email);
const caio = person('Caio', 'Fontes', 'Security Analyst', 'Security', patricia.email);

export const LARGE_PEOPLE = [
  helena, rafael, camila, tomas, patricia,
  bruno, larissa, diego, alineSilva, aline, marcos, felipe, julia, otavio, sandra, caio,
  tatiane, gustavo, renata,
  person('Ines', 'Carvalho', 'QA Engineer', 'Platform', bruno.email),
  person('Eduardo', 'Pires', 'Software Engineer', 'Platform', larissa.email),
  person('Paulo', 'Siqueira', 'Data Engineer', 'Platform', diego.email),
  person('Livia', 'Barbosa', 'Data Scientist', 'Data', felipe.email),
  person('Murilo', 'Cunha', 'Data Scientist', 'Data', felipe.email),
  person('Nathalia', 'Prado', 'Analyst', 'Data', julia.email),
  person('Bianca', 'Nogueira', 'Security Engineer', 'Security', sandra.email),
  person('Rodrigo', 'Matos', 'Security Engineer', 'Security', sandra.email),
  person('Yuri', 'Campos', 'Product Analyst', 'Product', marcos.email),
  person('Sofia', 'Leite', 'ML Engineer', 'Data', otavio.email),
  person('Vinicius', 'Duarte', 'Security Analyst', 'Security', caio.email),
];
