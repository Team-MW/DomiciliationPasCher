import { Children, useEffect, useRef, useState } from 'react';

/**
 * Formules de l'accueil sur une seule ligne qu'on fait glisser (doigt, trackpad, clavier).
 * Flèches et points en dessous pour la souris ; chaque carte se cale à l'arrêt (scroll-snap).
 * Un point par position possible : 2 sur ordinateur (2 formules visibles), 3 sur mobile (1 visible), aucun si toutes
 * les formules tiennent à l'écran.
 */
export default function PlanCarousel({ children, labels = [], regionLabel, prevLabel, nextLabel }) {
    const ref = useRef(null);
    const frame = useRef(0);
    const count = Children.count(children);
    const [view, setView] = useState({ active: 0, perView: 1, start: true, end: false });

    const measure = () => {
        const el = ref.current;
        const cards = el ? [...el.children] : [];
        if (!cards.length) return;
        // Nombre de formules entières visibles : largeur utile du rail (sans ses marges internes) / pas entre deux cartes.
        const style = window.getComputedStyle(el);
        const inner = el.clientWidth - parseFloat(style.paddingLeft || 0) - parseFloat(style.paddingRight || 0);
        const step = cards.length > 1 ? cards[1].offsetLeft - cards[0].offsetLeft : cards[0].offsetWidth;
        const gap = Math.max(0, step - cards[0].offsetWidth);
        const perView = step > 0 && inner > 0 ? Math.min(count, Math.max(1, Math.floor((inner + gap) / step + 0.01))) : 1;
        const lastPosition = count - perView;

        const box = el.getBoundingClientRect();
        let best = 0;
        let bestDistance = Infinity;
        cards.forEach((card, i) => {
            const distance = Math.abs(card.getBoundingClientRect().left - box.left - parseFloat(style.paddingLeft || 0));
            if (distance < bestDistance) { bestDistance = distance; best = i; }
        });
        const atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2;
        setView({
            active: atEnd ? lastPosition : Math.min(best, lastPosition),
            perView,
            start: el.scrollLeft <= 2,
            end: atEnd,
        });
    };

    const onScroll = () => {
        cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(measure);
    };

    useEffect(() => {
        frame.current = requestAnimationFrame(measure);
        window.addEventListener('resize', onScroll);
        return () => {
            cancelAnimationFrame(frame.current);
            window.removeEventListener('resize', onScroll);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- mesure du DOM au montage et au redimensionnement seulement
    }, []);

    const goTo = (index) => {
        const el = ref.current;
        const cards = el ? [...el.children] : [];
        if (!cards.length) return;
        const target = cards[Math.max(0, Math.min(cards.length - 1, index))];
        el.scrollTo({ left: target.offsetLeft - cards[0].offsetLeft, behavior: 'smooth' });
    };

    const { active, perView, start, end } = view;
    const positions = Math.max(1, count - perView + 1);

    return (
        <div className="ps-carousel">
            <div ref={ref} className="ps-cards" onScroll={onScroll} role="region" aria-label={regionLabel} tabIndex={0}>
                {children}
            </div>
            {positions > 1 && (
                <div className="ps-carousel-nav">
                    <button type="button" className="ps-nav-btn" onClick={() => goTo(active - 1)} disabled={start} aria-label={prevLabel}>
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
                    </button>
                    <div className="ps-dots">
                        {Array.from({ length: positions }, (_, i) => labels.slice(i, i + perView).join(' + ')).map((label, i) => (
                            <button
                                key={i}
                                type="button"
                                className={`ps-dot${i === active ? ' is-active' : ''}`}
                                aria-label={label}
                                aria-current={i === active ? 'true' : undefined}
                                onClick={() => goTo(i)}
                            />
                        ))}
                    </div>
                    <button type="button" className="ps-nav-btn" onClick={() => goTo(active + 1)} disabled={end} aria-label={nextLabel}>
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 18l6-6-6-6" /></svg>
                    </button>
                </div>
            )}
        </div>
    );
}
