SMART DARK MODE — extension (Chrome, Edge, Brave, Opera, Firefox)

INSTALLATION CHROME / EDGE / BRAVE
1. Décompresse ce dossier.
2. Ouvre chrome://extensions (ou edge://extensions)
3. Active le "Mode développeur" (en haut à droite).
4. "Charger l'extension non empaquetée" -> choisis le dossier décompressé.
5. Recharge les onglets déjà ouverts.

INSTALLATION FIREFOX
1. Dans le dossier, supprime manifest.json puis renomme manifest.firefox.json en manifest.json.
2. Ouvre about:debugging#/runtime/this-firefox
3. "Charger un module complémentaire temporaire" -> choisis le fichier manifest.json.
   (Temporaire : à refaire à chaque redémarrage de Firefox.)

UTILISATION
Clique sur l’icône de l’extension : le popup permet d’activer / désactiver le mode sombre sur le site (Désactivé / Filtre / Thème du site),
de régler luminosité, contraste, saturation et sépia en direct, de choisir un élément à corriger et de régler la détection automatique.
Sur une page lumineuse, un petit message apparaît en bas à droite :
- "Mode sombre disponible" : le site a son propre mode sombre -> clic sur Activer.
- "Mode sombre conseillé"  : page lumineuse -> clic sur Activer (filtre non destructif).
Le menu "⋯" permet de ne plus proposer sur le site, d'utiliser le filtre à la place,
ou (une fois activé) de choisir un élément dont les couleurs s'affichent mal.

Raccourcis : Alt+Shift+D = activer / désactiver ; Alt+Shift+P = choisir un élément à corriger.
Rien ne marche sur les pages système (chrome://, boutique d'extensions, visionneuse PDF...).
