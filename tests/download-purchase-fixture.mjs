// Cached 2000 AD inventory shape, with synthetic titles, identities, sizes, and filenames.
export const spotlight = {
  title: '2000 AD Character Spotlight by Rebellion',
  items: Array.from({length: 45}, (_, i) => {
    const name = `spotlight-${i + 1}`;
    return [name, `Spotlight Title ${i + 1}`, [['PDF', `${name}.pdf`, 1000 + i], ...(i < 7 ? [['CBZ', `${name}.cbz`, 2000 + i]] : [])]];
  })
};
