/**
 * Fond décoratif des en-têtes de page : une rue d'immeubles au pied de la section, dans l'esprit du visuel de l'accueil
 * mais en arrière-plan (transparence et fondu vers le haut gérés en CSS). Les immeubles hauts sont sur les côtés, ceux
 * du centre restent bas pour laisser le titre lisible ; le centre de domiciliation (tour vitrée) est à droite.
 *
 * Utilisation : ajouter la classe `has-skyline` à la section d'en-tête et placer <HeroSkyline /> en premier enfant.
 * `align="right"` pour un en-tête aligné à gauche : la rue entière, réduite, se place à droite du titre.
 * Purement décoratif (aria-hidden), aucune image à charger.
 */

import { Windows, Tree as BaseTree } from './buildingParts';
import './HeroSkyline.css';

/** Scène de 1440 × 300, sol à 288. */
const GROUND = 288;
const LIT = 'skyline-window-lit';

/** Silhouettes de la ville au loin : [x, largeur, sommet]. Basses au centre, sous le titre. */
const FAR = [
    [0, 48, 130], [44, 36, 168], [78, 58, 104], [250, 40, 176], [286, 52, 150], [334, 40, 196],
    [380, 70, 228], [452, 52, 246], [506, 80, 236], [588, 64, 252], [654, 90, 242], [746, 60, 250],
    [808, 86, 238], [896, 54, 248], [952, 70, 232], [1024, 44, 196], [1066, 58, 170],
    [1268, 40, 120], [1300, 54, 150], [1352, 40, 112], [1390, 50, 140],
];

function Tree(props) {
    return <BaseTree ground={GROUND} {...props} />;
}

/** Immeuble en pierre claire avec corniche. */
function StoneBuilding({ x, w, top, children }) {
    return (
        <g>
            <rect x={x} y={top} width={w} height={GROUND - top} rx="3" fill="url(#skylineStone)" stroke="#D2DDF5" />
            <rect x={x - 4} y={top - 7} width={w + 8} height="9" rx="2" fill="#C7D5F2" />
            {children}
        </g>
    );
}

/** Immeuble de bureaux à bandeaux vitrés. */
function BandBuilding({ x, w, top, bands, litBand }) {
    return (
        <StoneBuilding x={x} w={w} top={top}>
            {Array.from({ length: bands }, (_, i) => (
                <rect key={i} x={x + 10} y={top + 14 + i * 16} width={w - 20} height="9" rx="2" fill={i % 3 === 1 ? '#BFD3FB' : '#CFDDFB'} />
            ))}
            {litBand != null && (
                <rect x={x + 10} y={top + 14 + litBand * 16} width="22" height="9" rx="2" fill="#FDE68A" className={LIT} />
            )}
        </StoneBuilding>
    );
}

/** Le centre de domiciliation : tour vitrée, enseigne et hall d'entrée au numéro 150. */
function DomiciliationTower({ x, w, top }) {
    const right = x + w;
    const lobbyTop = GROUND - 38;
    return (
        <g>
            <polygon points={`${right},${top} ${right + 22},${top + 11} ${right + 22},${GROUND} ${right},${GROUND}`} fill="url(#skylineGlassSide)" />
            <polygon points={`${x},${top} ${right},${top} ${right + 22},${top + 11} ${x + 22},${top + 11}`} fill="#2B5FD9" />
            <rect x={x} y={top} width={w} height={GROUND - top} fill="url(#skylineGlass)" />
            <g stroke="#FFFFFF" strokeOpacity="0.2" strokeWidth="1">
                {Array.from({ length: 7 }, (_, i) => (
                    <line key={`v${i}`} x1={x + (i + 1) * 15} y1={top + 46} x2={x + (i + 1) * 15} y2={lobbyTop} />
                ))}
                {Array.from({ length: 11 }, (_, i) => (
                    <line key={`h${i}`} x1={x} y1={top + 50 + i * 16} x2={right} y2={top + 50 + i * 16} />
                ))}
            </g>
            <polygon points={`${x},${top} ${x + 50},${top} ${x},${top + 120}`} fill="#FFFFFF" opacity="0.14" />
            <rect x={x} y={top} width={w} height="10" fill="#163B9C" />
            <rect x={x + 12} y={top + 20} width={w - 24} height="19" rx="4" fill="#FFFFFF" />
            <g stroke="#1A56DB" strokeWidth="1.5" strokeLinecap="round" transform={`translate(${x + 23} ${top + 29.5})`}>
                <line x1="0" y1="-5" x2="0" y2="5" />
                <line x1="-4.3" y1="-2.5" x2="4.3" y2="2.5" />
                <line x1="-4.3" y1="2.5" x2="4.3" y2="-2.5" />
            </g>
            <text x={x + 32} y={top + 32.4} fontFamily="Inter, Helvetica, Arial, sans-serif" fontSize="7.4" fontWeight="800" letterSpacing="0.6" fill="#0F2E7A">DOMICILIATION</text>
            <rect x={x} y={lobbyTop} width={w} height="38" fill="#0F2E7A" />
            <rect x={x + 7} y={lobbyTop + 8} width="27" height="12" rx="2.5" fill="#FFFFFF" />
            <text x={x + 20.5} y={lobbyTop + 17} textAnchor="middle" fontFamily="Inter, Helvetica, Arial, sans-serif" fontSize="8" fontWeight="800" fill="#0F2E7A">150</text>
            <rect x={x + 42} y={lobbyTop + 3} width="48" height="5" rx="2" fill="#0A1E52" />
            <rect x={x + 48} y={lobbyTop + 9} width="36" height="29" fill="#A9C4FA" />
            <line x1={x + 66} y1={lobbyTop + 9} x2={x + 66} y2={GROUND} stroke="#0F2E7A" strokeWidth="1.3" />
        </g>
    );
}

export default function HeroSkyline({ align = 'center' }) {
    return (
        <div className={`hero-skyline hero-skyline--${align}`} aria-hidden="true">
            <svg viewBox="0 0 1440 300" preserveAspectRatio={align === 'right' ? 'xMaxYMax meet' : 'xMidYMax slice'} focusable="false">
                <defs>
                    <linearGradient id="skylineGlass" x1="0" y1="0" x2="1" y2="1">
                        <stop offset="0" stopColor="#4F86F7" />
                        <stop offset="0.55" stopColor="#1A56DB" />
                        <stop offset="1" stopColor="#1740A8" />
                    </linearGradient>
                    <linearGradient id="skylineGlassSide" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#1E40AF" />
                        <stop offset="1" stopColor="#162E7D" />
                    </linearGradient>
                    <linearGradient id="skylineStone" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0" stopColor="#FFFFFF" />
                        <stop offset="1" stopColor="#E6EDFB" />
                    </linearGradient>
                </defs>

                {/* Ville au loin */}
                <g fill="#D3E0FA">
                    {FAR.map(([x, w, top]) => (
                        <rect key={x} x={x} y={top} width={w} height={GROUND - top} />
                    ))}
                </g>

                {/* Côté gauche */}
                <StoneBuilding x={10} w={80} top={176}>
                    <Windows x={22} y={192} cols={3} rows={4} w={14} h={11} gapX={9} gapY={10} fill="#C3D5FA" lit={['1-2']} litClassName={LIT} />
                </StoneBuilding>
                <StoneBuilding x={96} w={132} top={128}>
                    <Windows x={110} y={146} cols={5} rows={6} w={16} h={12} gapX={8.5} gapY={9.5} fill="#C3D5FA" lit={['1-1', '3-4', '4-2']} litClassName={LIT} />
                    <rect x={146} y={GROUND - 24} width="30" height="24" rx="2" fill="#B9CDF7" />
                </StoneBuilding>
                <BandBuilding x={244} w={104} top={200} bands={4} litBand={2} />

                {/* Côté droit : bureaux, centre de domiciliation, immeuble en pierre */}
                <BandBuilding x={1020} w={96} top={206} bands={4} litBand={1} />
                <StoneBuilding x={1294} w={128} top={150}>
                    <Windows x={1304} y={168} cols={5} rows={5} w={14} h={12} gapX={9.5} gapY={10} fill="#C9DAFB" lit={['0-3', '2-1', '4-4']} litClassName={LIT} />
                </StoneBuilding>
                <DomiciliationTower x={1132} w={120} top={36} />

                {/* Trottoir et arbres */}
                <rect x="0" y={GROUND} width="1440" height={300 - GROUND} fill="#E9EEF7" />
                <line x1="0" y1={GROUND + 0.5} x2="1440" y2={GROUND + 0.5} stroke="#CBD5E1" />
                <Tree x={70} scale={0.7} />
                <Tree x={236} scale={0.8} />
                <Tree x={364} scale={0.9} />
                <Tree x={560} scale={0.55} />
                <Tree x={860} scale={0.6} />
                <Tree x={1006} scale={0.85} />
                <Tree x={1282} scale={0.8} />
                <Tree x={1430} scale={0.7} />
            </svg>
        </div>
    );
}
