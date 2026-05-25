# MATELLA PIRATE WIKI

Explorador local y publicable en GitHub Pages con enlaces del contenido wiki principal de FMHY.

## Abrir

- Sitio principal: `index.html`
- Explorador: `fmhy-links.html`
- Auditoria: `fmhy-links-audit.json`

## Regenerar

```bash
node scripts/extract-fmhy-links.mjs
```

El generador extrae las paginas principales de `https://fmhy.net`, conserva el orden de FMHY y crea el HTML navegable con selector `ES/EN`.
