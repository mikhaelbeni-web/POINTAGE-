// Fiche salarié générique « Directeur <magasin> » (prénom « Directeur »), en plus de la fiche au nom de la personne.
export const isDirectorSheet = (e) => (e?.firstName || "").trim().toLowerCase() === "directeur";

// Salariés affichés en mode manager : seul l'admin voit les fiches génériques « Directeur ».
// Affichage uniquement : la badgeuse et les données enregistrées ne passent pas par ce filtre.
export const staffForRole = (employees, role) => (role === "admin" ? employees : employees.filter((e) => !isDirectorSheet(e)));
