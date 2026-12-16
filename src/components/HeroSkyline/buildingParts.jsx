/**
 * Éléments d'illustration communs aux scènes d'immeubles (visuel de l'accueil et fond des en-têtes de page).
 */

/** Fenêtres d'une façade : grille de rectangles (lit = fenêtres éclairées, qui scintillent doucement). */
export function Windows({ x, y, cols, rows, w, h, gapX, gapY, fill, lit = [], litClassName = 'hero-bld-window-lit' }) {
    const cells = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            const isLit = lit.includes(`${r}-${c}`);
            cells.push(
                <rect
                    key={`${r}-${c}`}
                    x={x + c * (w + gapX)}
                    y={y + r * (h + gapY)}
                    width={w}
                    height={h}
                    rx="1.5"
                    fill={isLit ? '#FDE68A' : fill}
                    className={isLit ? litClassName : undefined}
                />,
            );
        }
    }
    return <g>{cells}</g>;
}

/** Arbre stylisé posé sur le trottoir (ground = niveau du sol dans la scène). */
export function Tree({ x, ground, scale = 1 }) {
    return (
        <g transform={`translate(${x} ${ground}) scale(${scale})`}>
            <rect x="-2.5" y="-18" width="5" height="18" rx="1.5" fill="#8B6B47" />
            <circle cx="0" cy="-30" r="15" fill="#34D399" />
            <circle cx="-8" cy="-24" r="10" fill="#10B981" />
            <circle cx="8" cy="-25" r="11" fill="#2DD4A3" />
        </g>
    );
}
