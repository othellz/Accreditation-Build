export const SAMPLE_DAYS = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];

const FIRST = ['Ada', 'Chinedu', 'Bola', 'Tunde', 'Ngozi', 'Emeka', 'Funmi', 'Ike', 'Kemi', 'Segun', 'Amaka', 'Yemi', 'Obi', 'Zainab', 'Femi', 'Halima', 'Dayo', 'Uche', 'Tolu', 'Musa'];
const LAST = ['Okafor', 'Adeyemi', 'Balogun', 'Eze', 'Ibrahim', 'Okonkwo', 'Bello', 'Nwosu', 'Ogunleye', 'Danjuma', 'Afolabi', 'Chukwu'];
const FIRST_B = ['Chioma', 'Kelechi', 'Aisha', 'Babatunde', 'Nkechi', 'Olumide', 'Sade', 'Gbenga', 'Hauwa', 'Jide', 'Lola', 'Nnamdi'];
const LAST_B = ['Oyelaran', 'Umeh', 'Abubakar', 'Fashola', 'Igwe', 'Lawal', 'Onyeka', 'Sanni'];
const SIZES = ['S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

function make(n, seed, roles, first = FIRST, last = LAST) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const role = roles[i % roles.length];
    out.push({
      name: `${first[(i * 7 + seed) % first.length]} ${last[i % last.length]}`,
      position: role[0],
      job: role[1],
      period: i % 4 === 0 ? 'Before Event Only' : 'Before & During Event',
      size: SIZES[(i + seed) % SIZES.length],
      days: SAMPLE_DAYS.map((_, d) => (i % 4 === 0 ? d < 2 : (i + d) % 5 !== 0)),
    });
  }
  return out;
}

// Teams for the demo: [name, group index, receives T-shirts]
export const SAMPLE_TEAMS = [
  ['Production', 0, true],
  ['Security', 0, false],
  ['Brand Activation', 1, true],
];

// One file per team. A team's file can hold people from several companies.
export function samplePeople() {
  const production = make(24, 1, [
    ['Stage Manager', 'Runs the main stage changeovers'],
    ['Rigger', 'Truss and lighting rig setup, backstage'],
    ['Sound Engineer', 'Front of house mix and monitors'],
    ['Runner', 'Moves equipment between stores and stage'],
  ]);
  return [
    {
      file: 'Production_team.xlsx',
      team: 'Production',
      teamLead: 'Kunle Ajayi',
      contact: '0803 123 4567',
      // Mostly Stagecraft crew, with a few contractors from Lumen Stage & Sound.
      people: production.filter((_, i) => i % 6 !== 5)
        .map((p, i) => ({ ...p, company: i % 5 === 4 ? 'Lumen Stage & Sound Ltd' : 'Stagecraft Productions' })),
    },
    {
      file: 'Security_team.xlsx',
      team: 'Security',
      teamLead: 'Garba Lawal',
      contact: '0805 222 1100',
      people: production.filter((_, i) => i % 6 === 5).map((p, i) => ({
        ...p, position: 'Security Officer', job: 'Gate and crowd control at the stage barrier',
        company: i % 2 ? 'Shield Guard Services' : 'Stagecraft Productions',
      })),
    },
    {
      file: 'Brand_Activation_team.xlsx',
      team: 'Brand Activation',
      teamLead: 'Ifeoma Obi',
      contact: '+234 812 555 0199',
      people: make(16, 4, [
        ['Brand Ambassador', 'Activation booth in the main arena'],
        ['Bar Supervisor', 'Manages the VIP bar'],
        ['Logistics', 'Stock deliveries before gates open'],
      ], FIRST_B, LAST_B).map((p, i) => ({
        ...p,
        name: i === 5 ? 'Chinedu Okafor' : p.name, // also on the Production list: shows the duplicate flag
        company: i % 4 === 3 ? 'Cene' : 'Brightside Beverages',
      })),
    },
  ];
}
