export const ENGLISH_NAMES = Object.freeze([
  'Clara', 'Ethan', 'Maya', 'Lucas', 'Nora', 'Owen', 'Chloe', 'Liam', 'Iris', 'Leo',
  'Alice', 'Oliver', 'Emma', 'Noah', 'Grace', 'James', 'Lily', 'Henry', 'Ella', 'Jack',
  'Sophie', 'Theo', 'Ruby', 'Finn', 'Eva', 'Miles', 'Lucy', 'Felix', 'Anna', 'Oscar',
  'Stella', 'Arthur', 'Hazel', 'Julian', 'Violet', 'Caleb', 'Rose', 'Adam', 'Audrey', 'Daniel',
  'Cora', 'Isaac', 'Elena', 'Aaron', 'Naomi', 'Nathan', 'Mila', 'Ryan', 'Leah', 'Luke',
  'Julia', 'Evan', 'Elise', 'Alex', 'Isabel', 'Dylan', 'Zoe', 'Cole', 'Molly', 'Max',
  'Sarah', 'Sam', 'Claire', 'Ben', 'Amy', 'David', 'Laura', 'Eric', 'Diana', 'Ian',
  'Paige', 'Joel', 'Tessa', 'Kai', 'Freya', 'Leon', 'Daisy', 'Louis', 'June', 'Mason',
  'Olive', 'Nolan', 'Aria', 'Peter', 'Esme', 'Reid', 'Flora', 'Sean', 'Ada', 'Seth',
  'Celia', 'Simon', 'Lena', 'Toby', 'Nina', 'Wesley', 'Thea', 'Zach', 'Willa', 'Hugo',
]);

/** Names are unique ignoring case and whitespace; exhaustion uses a readable suffix. */
export function pickRandomEnglishName(excludeNames = []) {
  const used = new Set(Array.from(excludeNames, name => String(name).trim().toLocaleLowerCase()));
  const available = ENGLISH_NAMES.filter(name => !used.has(name.toLocaleLowerCase()));
  if (available.length) return available[Math.floor(Math.random() * available.length)];
  const base = ENGLISH_NAMES[Math.floor(Math.random() * ENGLISH_NAMES.length)];
  let suffix = 2;
  while (used.has(`${base} ${suffix}`.toLocaleLowerCase())) suffix++;
  return `${base} ${suffix}`;
}
