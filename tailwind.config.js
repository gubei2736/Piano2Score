/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      fontFamily: {
        sans: ["Inter", "-apple-system", "BlinkMacSystemFont", "PingFang SC", "sans-serif"],
        mono: ["JetBrains Mono", "Consolas", "monospace"],
        serifMusic: ["Noto Serif SC", "Georgia", "serif"],
      },
    },
  },
  plugins: [],
};
