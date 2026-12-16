/**
 * Visuel de l'accueil : l'immeuble du centre de domiciliation sur toute la hauteur de la section, du bord de la colonne
 * jusqu'au bord droit de l'écran (illustration SVG, aucune image à charger). La scène fait 900 px de large pour remplir
 * les écrans larges sans jamais couper l'enseigne ; elle est recadrée par le bas (preserveAspectRatio « xMidYMax slice »).
 * Seule la description pour les lecteurs d'écran vient des traductions (home.heroCard.illustrationAlt).
 */

import { useEffect, useState } from 'react';

/** Niveau du sol dans la scène (viewBox 900 × 500). */
const GROUND = 450;

/**
 * Tablette et mobile : la tour sert de fond derrière le texte. Le cadrage commence sous l'enseigne (sinon son cadre
 * blanc tomberait derrière le titre) : la tour semble monter au-delà de l'écran, l'entrée reste visible en bas.
 */
const COMPACT_QUERY = '(max-width: 1100px)';
/** Téléphone : cadrage vertical qui montre l'immeuble entier (toit, façade, entrée) derrière le haut de la section. */
const PORTRAIT_QUERY = '(max-width: 600px)';
const VIEW = {
    wide: { viewBox: '0 0 900 500', align: 'xMidYMax slice' },
    compact: { viewBox: '190 110 540 350', align: 'xMidYMax slice' },
    portrait: { viewBox: '290 0 340 470', align: 'xMidYMid slice' },
};

function useMediaQuery(query) {
    const [matches, setMatches] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(query).matches));
    useEffect(() => {
        const mq = typeof window !== 'undefined' ? window.matchMedia?.(query) : null;
        if (!mq) return undefined;
        const onChange = (e) => setMatches(e.matches);
        mq.addEventListener?.('change', onChange);
        return () => mq.removeEventListener?.('change', onChange);
    }, [query]);
    return matches;
}

/** Fenêtres d'une façade : grille de rectangles (lit = fenêtres éclairées, qui scintillent doucement). */
function Windows({ x, y, cols, rows, w, h, gapX, gapY, fill, lit = [] }) {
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
                    className={isLit ? 'hero-bld-window-lit' : undefined}
                />,
            );
        }
    }
    return <g>{cells}</g>;
}

/** Arbre stylisé posé sur le trottoir. */
function Tree({ x, scale = 1 }) {
    return (
        <g transform={`translate(${x} ${GROUND}) scale(${scale})`}>
            <rect x="-2.5" y="-18" width="5" height="18" rx="1.5" fill="#8B6B47" />
            <circle cx="0" cy="-30" r="15" fill="#34D399" />
            <circle cx="-8" cy="-24" r="10" fill="#10B981" />
            <circle cx="8" cy="-25" r="11" fill="#2DD4A3" />
        </g>
    );
}

/** Mur de boîtes aux lettres à côté de l'entrée : le courrier, cœur de la domiciliation. */
function Mailboxes({ x, y }) {
    const boxes = [];
    for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) {
            const bx = x + 3 + c * 9.5;
            const by = y + 3 + r * 9;
            boxes.push(
                <g key={`${r}-${c}`}>
                    <rect x={bx} y={by} width="8" height="7.5" rx="1" fill="#F8FAFC" stroke="#94A3B8" strokeWidth="0.6" />
                    <line x1={bx + 1.8} y1={by + 2.4} x2={bx + 6.2} y2={by + 2.4} stroke="#64748B" strokeWidth="0.8" strokeLinecap="round" />
                </g>,
            );
        }
    }
    return (
        <g>
            <rect x={x} y={y} width="34.5" height="33" rx="2.5" fill="#CBD5E1" />
            {boxes}
        </g>
    );
}

export default function HeroBuilding({ card, children }) {
    const lobbyTop = GROUND - 48;
    const compact = useMediaQuery(COMPACT_QUERY);
    const portrait = useMediaQuery(PORTRAIT_QUERY);
    const view = portrait ? VIEW.portrait : compact ? VIEW.compact : VIEW.wide;
    return (
        <div className="hero-bld-panel">
            <svg className="hero-bld-scene" viewBox={view.viewBox} preserveAspectRatio={view.align} role="img" aria-label={card.illustrationAlt}>
                <defs>
                    <linearGradient id="heroBldSky" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#D6E4FF" />
                        <stop offset="1" stopColor="#F8FAFF" />
                    </linearGradient>
                    <linearGradient id="heroBldGlass" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0" stopColor="#4F86F7" />
                        <stop offset="0.55" stopColor="#1A56DB" />
                        <stop offset="1" stopColor="#1740A8" />
                    </linearGradient>
                    <linearGradient id="heroBldGlassSide" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#1E40AF" />
                        <stop offset="1" stopColor="#162E7D" />
                    </linearGradient>
                    <linearGradient id="heroBldStone" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#FFFFFF" />
                        <stop offset="1" stopColor="#E6EDFB" />
                    </linearGradient>
                </defs>

                {/* Ciel (toute la largeur) */}
                <rect width="900" height="500" fill="url(#heroBldSky)" />

                {/* Immeubles des côtés : visibles sur les écrans larges */}
                <g fill="#D3E0FA" opacity="0.8">
                    <rect x="0" y="292" width="40" height="158" />
                    <rect x="862" y="300" width="38" height="150" />
                </g>
                <rect x="20" y="270" width="132" height={GROUND - 270} rx="3" fill="url(#heroBldStone)" stroke="#D2DDF5" />
                <rect x="16" y="263" width="140" height="10" rx="2" fill="#C7D5F2" />
                <Windows x={34} y={288} cols={4} rows={7} w={16} h={12} gapX={14} gapY={12} fill="#C3D5FA" lit={['2-2', '5-1']} />
                <rect x="744" y="236" width="136" height={GROUND - 236} rx="3" fill="url(#heroBldStone)" stroke="#D2DDF5" />
                <rect x="740" y="229" width="144" height="10" rx="2" fill="#C7D5F2" />
                <Windows x={758} y={254} cols={6} rows={8} w={12} h={14} gapX={8.5} gapY={8.5} fill="#C9DAFB" lit={['1-4', '4-1', '6-3']} />

                {/* Trottoir sur toute la largeur */}
                <rect x="0" y={GROUND} width="900" height={500 - GROUND} fill="#E9EEF7" />
                <line x1="0" y1={GROUND + 0.5} x2="900" y2={GROUND + 0.5} stroke="#CBD5E1" />

                {/* Scène centrale (composition d'origine, décalée au milieu des 900 px) */}
                <g transform="translate(170 0)">
                {/* Soleil, nuages */}
                <circle cx="478" cy="72" r="84" fill="#FFFFFF" opacity="0.35" />
                <circle cx="478" cy="72" r="42" fill="#FFFFFF" opacity="0.8" />
                <g className="hero-bld-cloud" fill="#FFFFFF" opacity="0.9">
                    <ellipse cx="96" cy="70" rx="36" ry="12" />
                    <ellipse cx="122" cy="61" rx="21" ry="12" />
                    <ellipse cx="77" cy="63" rx="15" ry="9" />
                </g>
                <g className="hero-bld-cloud hero-bld-cloud-late" fill="#FFFFFF" opacity="0.75">
                    <ellipse cx="470" cy="160" rx="28" ry="9" />
                    <ellipse cx="490" cy="153" rx="16" ry="9" />
                </g>

                {/* Ville au loin */}
                <g fill="#D3E0FA" opacity="0.8">
                    <rect x="0" y="300" width="36" height="150" />
                    <rect x="32" y="332" width="28" height="118" />
                    <rect x="502" y="282" width="32" height="168" />
                    <rect x="528" y="322" width="32" height="128" />
                    <rect x="184" y="250" width="20" height="200" />
                    <rect x="376" y="262" width="24" height="188" />
                </g>

                {/* Immeuble de gauche (pierre claire) */}
                <rect x="40" y="220" width="144" height={GROUND - 220} rx="3" fill="url(#heroBldStone)" stroke="#D2DDF5" />
                <rect x="36" y="213" width="152" height="10" rx="2" fill="#C7D5F2" />
                <Windows x={53} y={238} cols={5} rows={8} w={16} h={12} gapX={9.5} gapY={9.5} fill="#C3D5FA" lit={['1-1', '2-4', '4-3', '6-0']} />
                <rect x="96" y={GROUND - 32} width="32" height="32" rx="2" fill="#B9CDF7" />
                <line x1="112" y1={GROUND - 32} x2="112" y2={GROUND} stroke="#93AEEA" strokeWidth="1.2" />

                {/* Immeuble de droite (bandeaux vitrés) */}
                <rect x="392" y="186" width="136" height={GROUND - 186} rx="3" fill="url(#heroBldStone)" stroke="#D2DDF5" />
                <rect x="388" y="180" width="144" height="10" rx="2" fill="#C7D5F2" />
                <rect x="443" y="164" width="3" height="16" fill="#94A3B8" />
                <circle cx="444.5" cy="161" r="2.8" fill="#EF4444" />
                {Array.from({ length: 11 }, (_, i) => (
                    <rect key={i} x="403" y={202 + i * 21} width="114" height="11" rx="2" fill={i % 3 === 1 ? '#BFD3FB' : '#CFDDFB'} />
                ))}
                <rect x="403" y={202 + 5 * 21} width="26" height="11" rx="2" fill="#FDE68A" className="hero-bld-window-lit" />

                {/* Tour centrale : le centre de domiciliation */}
                <polygon points={`356,46 386,60 386,${GROUND} 356,${GROUND}`} fill="url(#heroBldGlassSide)" />
                <polygon points="196,46 356,46 386,60 226,60" fill="#2B5FD9" />
                <rect x="196" y="46" width="160" height={GROUND - 46} fill="url(#heroBldGlass)" />
                {/* Montants et planchers du mur-rideau */}
                <g stroke="#FFFFFF" strokeOpacity="0.2" strokeWidth="1">
                    {[1, 2, 3, 4, 5, 6, 7].map((i) => (
                        <line key={`v${i}`} x1={196 + i * 20} y1="108" x2={196 + i * 20} y2={lobbyTop} />
                    ))}
                    {Array.from({ length: 16 }, (_, i) => (
                        <line key={`h${i}`} x1="196" y1={112 + i * 18} x2="356" y2={112 + i * 18} />
                    ))}
                </g>
                {/* Reflets du verre */}
                <polygon points="196,46 262,46 196,200" fill="#FFFFFF" opacity="0.14" />
                <polygon points="306,46 338,46 196,330 196,280" fill="#FFFFFF" opacity="0.07" />
                {/* Couronnement et enseigne (l'enseigne est masquée sur mobile : elle tomberait derrière le titre) */}
                <rect x="196" y="46" width="160" height="13" fill="#163B9C" />
                <g className="hero-bld-sign">
                <rect x="214" y="72" width="124" height="24" rx="5" fill="#FFFFFF" />
                <g stroke="#1A56DB" strokeWidth="1.8" strokeLinecap="round" transform="translate(228 84)">
                    <line x1="0" y1="-6" x2="0" y2="6" />
                    <line x1="-5.2" y1="-3" x2="5.2" y2="3" />
                    <line x1="-5.2" y1="3" x2="5.2" y2="-3" />
                </g>
                <text x="240" y="88.4" fontFamily="Inter, Helvetica, Arial, sans-serif" fontSize="9" fontWeight="800" letterSpacing="0.9" fill="#0F2E7A">DOMICILIATION</text>
                </g>

                {/* Hall d'entrée : numéro, marquise, portes vitrées, boîtes aux lettres */}
                <rect x="196" y={lobbyTop} width="160" height="48" fill="#0F2E7A" />
                <rect x="204" y={lobbyTop + 9} width="34" height="15" rx="3" fill="#FFFFFF" />
                <text x="221" y={lobbyTop + 20} textAnchor="middle" fontFamily="Inter, Helvetica, Arial, sans-serif" fontSize="10" fontWeight="800" fill="#0F2E7A">150</text>
                <rect x="244" y={lobbyTop + 3} width="64" height="6" rx="2" fill="#0A1E52" />
                <rect x="252" y={lobbyTop + 11} width="48" height="37" fill="#A9C4FA" />
                <line x1="276" y1={lobbyTop + 11} x2="276" y2={GROUND} stroke="#0F2E7A" strokeWidth="1.5" />
                <rect x="252" y={lobbyTop + 11} width="48" height="37" fill="#FFFFFF" opacity="0.18" />
                <Mailboxes x={313} y={lobbyTop + 12} />

                {/* Allée et arbres (le trottoir est dessiné sur toute la largeur, plus bas) */}
                <polygon points={`252,${GROUND} 300,${GROUND} 322,500 230,500`} fill="#F4F7FC" />
                <Tree x={172} />
                <Tree x={398} scale={0.92} />
                <Tree x={24} scale={0.8} />
                <Tree x={540} scale={0.85} />
                </g>
                <Tree x={164} scale={0.9} />
                <Tree x={890} scale={0.8} />
            </svg>
            {children}
        </div>
    );
}
