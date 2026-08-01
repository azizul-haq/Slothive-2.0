// Design tokens ported from the approved prototype (slothive-prototype.html).
// NOTE: if/when the design PDF referenced in the Kilo Code prompt is supplied,
// replace this palette with the one extracted from that PDF (see
// docs/SlotHive-KiloCode-Prompt.md §3) and re-run the Tailwind build —
// every page consumes these tokens by class name, so a palette swap here
// propagates everywhere without touching page markup.
module.exports = {
  content: ['./public/**/*.html'],
  theme: {
    extend: {
      colors: {
        base:    '#0a0a13',
        s1:      '#12121e',
        s2:      '#171726',
        s3:      '#1d1d30',
        bord:    '#26263c',
        bordlt:  '#333350',
        tx:      '#f2f1f7',
        tx2:     '#a19eb8',
        tx3:     '#6e6b8a',
        accent:  '#6d5ef0',
        accent2: '#8b7dfb',
        ok:      '#34c77b',
        warn:    '#e0a742',
        danger:  '#e0546b',
      },
      fontFamily: {
        sans: ['Inter', 'sans-serif'],
        mono: ['JetBrains Mono', 'monospace'],
      },
      boxShadow: {
        hive: '0 0 0 1px rgba(109,94,240,.15), 0 8px 24px -8px rgba(109,94,240,.25)',
      },
    },
  },
  plugins: [],
};
