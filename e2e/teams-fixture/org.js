/**
 * The fictional company the fake Teams serves. The cast comes from
 * legacy/examples/sample-people.csv (Contoso, nobody real), plus:
 *  - a second "Ferraz, Aline" with a DIFFERENT e-mail under a DIFFERENT manager
 *    (the namesake case the crawler must keep apart),
 *  - one more engineer so the tree has 12 people in 4 tiers (3 levels below the CTO),
 *  - two people who only show up in "Works with" lists and are NOT part of the
 *    reporting structure (they must never enter the graph).
 */
export const ME = 'me.crawler@contoso.com'; // the logged-in user: a decoy mailto outside the card

const p = (first, last, email, title, dept, phone, manager, office = 'Sao Paulo', company = 'Contoso') => ({
  first, last, email, title, dept, phone, manager, office, company,
  mobile: phone.replace('5550-', '9888-'),
});

export const PEOPLE = [
  p('Helena', 'Braga', 'helena.braga@contoso.com', 'Chief Technology Officer', 'Technology', '+55 11 5550-0101', null),
  p('Rafael', 'Nunes', 'rafael.nunes@contoso.com', 'Engineering Manager', 'Platform', '+55 11 5550-0102', 'helena.braga@contoso.com'),
  p('Camila', 'Duarte', 'camila.duarte@contoso.com', 'Product Manager', 'Product', '+55 11 5550-0103', 'helena.braga@contoso.com'),
  p('Bruno', 'Tavares', 'bruno.tavares@contoso.com', 'Senior Software Engineer', 'Platform', '+55 11 5550-0104', 'rafael.nunes@contoso.com'),
  p('Larissa', 'Menezes', 'larissa.menezes@contoso.com', 'Software Engineer', 'Platform', '+55 11 5550-0105', 'rafael.nunes@contoso.com'),
  p('Diego', 'Pacheco', 'diego.pacheco@contoso.com', 'Data Engineer', 'Platform', '+55 11 5550-0106', 'rafael.nunes@contoso.com'),
  // Rafael's Aline is listed last under him; Camila's Aline is the sample cast's own.
  p('Aline', 'Ferraz', 'aline.ferraz.silva@contoso.com', 'Quality Engineer', 'Platform', '+55 11 5550-0107', 'rafael.nunes@contoso.com'),
  p('Aline', 'Ferraz', 'aline.ferraz@contoso.com', 'Product Designer', 'Product', '+55 11 5550-0108', 'camila.duarte@contoso.com'),
  p('Marcos Vinicius', 'Rocha', 'marcos.rocha@contoso.com', 'Product Analyst', 'Product', '+55 11 5550-0109', 'camila.duarte@contoso.com'),
  p('Tatiane', 'Lopes', 'tatiane.lopes@contoso.com', 'Junior Software Engineer', 'Platform', '+55 11 5550-0110', 'bruno.tavares@contoso.com'),
  p('Gustavo', 'Lima', 'gustavo.lima@contoso.com', 'Engineering Intern', 'Platform', '+55 11 5550-0111', 'bruno.tavares@contoso.com'),
  p('Renata', 'Coelho', 'renata.coelho@contoso.com', 'Site Reliability Engineer', 'Platform', '+55 11 5550-0112', 'diego.pacheco@contoso.com'),
];

/** Only ever seen in "Works with": not in the reporting structure. */
export const PEERS = [
  { first: 'Vitor', last: 'Barros', email: 'vitor.barros@contoso.com', title: 'Finance Analyst', dept: 'Finance', phone: '+55 11 5550-0201', mobile: '+55 11 9888-0201', office: 'Sao Paulo', company: 'Contoso' },
  { first: 'Marina', last: 'Cardoso', email: 'marina.cardoso@contoso.com', title: 'Legal Counsel', dept: 'Legal', phone: '+55 11 5550-0202', mobile: '+55 11 9888-0202', office: 'Sao Paulo', company: 'Contoso' },
];

export const SEED = 'helena.braga@contoso.com';
export const displayName = (person) => `${person.last}, ${person.first}`;
