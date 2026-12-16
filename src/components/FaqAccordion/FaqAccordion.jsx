/**
 * Questions fréquentes en accordéon, partagées par l'accueil, Services et Tarifs (une seule mise en forme : les
 * anciennes règles .faq-* de chaque page se contredisaient). Une seule réponse ouverte à la fois ; les réponses
 * fermées restent dans la page (référencement) mais sont inertes (ni focus, ni lecture par les lecteurs d'écran).
 */

import { useId, useState } from 'react';
import './FaqAccordion.css';

export default function FaqAccordion({ items, className = '' }) {
    const [openIndex, setOpenIndex] = useState(null);
    const baseId = useId();

    return (
        <div className={`faq-acc${className ? ` ${className}` : ''}`}>
            {items.map((item, i) => {
                const isOpen = openIndex === i;
                const questionId = `${baseId}q${i}`;
                const answerId = `${baseId}a${i}`;
                return (
                    <div key={i} className={`faq-acc-item${isOpen ? ' is-open' : ''}`}>
                        <h3 className="faq-acc-heading">
                            <button
                                type="button"
                                id={questionId}
                                className="faq-acc-question"
                                aria-expanded={isOpen}
                                aria-controls={answerId}
                                onClick={() => setOpenIndex(isOpen ? null : i)}
                            >
                                <span className="faq-acc-num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
                                <span className="faq-acc-text">{item.q}</span>
                                <span className="faq-acc-toggle" aria-hidden="true">
                                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round">
                                        <line x1="12" y1="5" x2="12" y2="19" />
                                        <line x1="5" y1="12" x2="19" y2="12" />
                                    </svg>
                                </span>
                            </button>
                        </h3>
                        <div
                            id={answerId}
                            role="region"
                            aria-labelledby={questionId}
                            className="faq-acc-panel"
                            {...(isOpen ? {} : { inert: '' })}
                        >
                            <div className="faq-acc-panel-inner">
                                <div className="faq-acc-answer">{item.a}</div>
                            </div>
                        </div>
                    </div>
                );
            })}
        </div>
    );
}
