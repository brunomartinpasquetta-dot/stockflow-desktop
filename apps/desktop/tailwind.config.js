import plugin from 'tailwindcss/plugin'

/** @type {import('tailwindcss').Config} */
export default {
  // Tema oscuro por CLASE en <html> (no por el sistema operativo): lo elige el
  // comercio en Configuración y se recuerda por PC. Ver src/lib/tema.ts.
  darkMode: ['class'],
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        success: {
          DEFAULT: 'hsl(var(--success))',
          foreground: 'hsl(var(--success-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        popover: {
          DEFAULT: 'hsl(var(--popover))',
          foreground: 'hsl(var(--popover-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        sidebar: {
          DEFAULT: 'hsl(var(--sidebar))',
          foreground: 'hsl(var(--sidebar-foreground))',
        },
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
      fontSize: {
        // densidad compacta para uso continuo
        base: ['0.875rem', { lineHeight: '1.35rem' }],
        sm: ['0.8125rem', { lineHeight: '1.2rem' }],
        xs: ['0.75rem', { lineHeight: '1.05rem' }],
      },
      keyframes: {
        'fade-in': { from: { opacity: '0' }, to: { opacity: '1' } },
      },
      animation: {
        'fade-in': 'fade-in 120ms ease-out',
      },
    },
  },
  plugins: [
    // CELULARES Y TABLETS (acceso remoto y terminal por navegador).
    // `movil:` actúa SÓLO si la interfaz corre en el navegador (clase `sf-web`
    // en <html>, la pone el puente web) Y la pantalla mide menos de 1024 px;
    // `celu:` lo mismo por debajo de 640 px. En la app instalada y en una PC
    // no cambia nada: la clase no existe ahí y el ancho no alcanza.
    plugin(({ addVariant }) => {
      addVariant('movil', '@media (max-width: 1023.98px) { .sf-web & }')
      addVariant('celu', '@media (max-width: 639.98px) { .sf-web & }')
    }),
  ],
}
