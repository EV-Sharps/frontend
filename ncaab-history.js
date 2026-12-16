// Both lines of a matchup describe the selected bet, including the opponent's history.
const NcaabHistoryUI = (() => {
	const windows = { L5: "L5", L10: "L10", L20: "L20", szn: "Season", lyr: "Last year" };
	const paired = row => !!row.oppHistory && !row.player && !row.blurred;
	const percent = rate => hitRatePercent(rate) === null ? "—" : rate.p + "%";
	const record = rate => !rate ? "—" : (rate.t ? `${rate.w}/${rate.t}` : "—")
		+ (rate.pushes ? ` · ${rate.pushes} push${rate.pushes === 1 ? "" : "es"}` : "");

	function teams(row) {
		const prop = row.prop.replace(/^[12]h_/, "");
		const name = (id, fallback) => String(id || fallback || "—").toUpperCase();
		const a = name(row.teamId, row.team), b = name(row.oppId, row.opp);
		const side = `${row.historyUnder ? "under" : "over"} ${row.handicap}`;
		const spread = `${Number(row.handicap) > 0 ? "+" : ""}${row.handicap}`;
		let labels;
		if (prop === "ml") labels = [a + " wins", b + " losses"];
		else if (prop === "spread") labels = [a + " " + spread, b + " opponents " + spread];
		else if (prop === "total") labels = [a + " games " + side, b + " games " + side];
		else labels = [a + " scored " + side, b + " allowed " + side];
		return [
			{ name: a, label: a, description: labels[0], data: row },
			{ name: b, label: prop === "total" ? b : "vs " + b, description: labels[1], data: row.oppHistory },
		];
	}

	function result(value, data) {
		if (value === data.historyLine) return "push";
		return (data.historyUnder ? value < data.historyLine : value > data.historyLine) ? "hit" : "miss";
	}

	function strip({ label, description, data }) {
		const recent = data.logs.slice(-10);
		const marks = recent.map(v => `<i class="nch-${result(v, data)}"></i>`).join("");
		return `<span class="nch-strip" title="${escapeHtml(description)} · ${record(data.hitRates.L10)}">
			<strong>${escapeHtml(label)}</strong>${recent.length ? '<i></i>'.repeat(10-recent.length) + marks : '<span>—</span>'}
		</span>`;
	}

	function logButton(row) {
		const sides = teams(row);
		const button = document.createElement("button");
		button.type = "button";
		button.className = "nch-button";
		button.setAttribute("aria-haspopup", "dialog");
		button.setAttribute("aria-label", "Game logs. " + sides.map(s => s.description + " " + record(s.data.hitRates.L10)).join(". "));
		button.innerHTML = `<span class="nch-pair">${sides.map(strip).join("")}</span><span aria-hidden="true">⌄</span>`;
		button.addEventListener("click", event => {
			event.stopPropagation();
			openDetails(row, sides);
		});
		return button;
	}

	function rateColumn(key) {
		const scalar = key === "szn" || key === "lyr";
		return {
			title: windows[key] + "<br>Hit Rate",
			field: scalar ? (key === "szn" ? "hitRate" : "hitRateLYR") : "hitRates." + key,
			width: key === "L10" ? 84 : 60, responsive: 2,
			sorter: scalar ? "number" : hitRateSorter,
			headerTooltip: "Main lines show both teams at the selected line. Pushes are excluded. Sort uses the first team.",
			formatter(cell) {
				const row = cell.getRow().getData();
				if (!paired(row)) return scalar ? percentFormatterLYR(cell) : hitRateFormatter(cell);
				const rates = [row.hitRates[key], row.oppHistory.hitRates[key]];
				return `<span class="nch-pair">${rates.map(rate =>
					`<span>${percent(rate)}${key === "L10" && rate?.t ? ` <small>${rate.w}/${rate.t}</small>` : ""}</span>`
				).join("")}</span>`;
			},
			tooltip(event, cell) {
				const row = cell.getRow().getData();
				if (row.blurred) return "";
				if (paired(row)) return teams(row).map(s =>
					escapeHtml(s.description) + "  " + record(s.data.hitRates[key])).join("   ·   ");
				return row.hitRates?.[key] ? record(row.hitRates[key]) : "";
			},
		};
	}

	function columns() {
		return [{
			title: "Game Logs<br>Most recent →", field: "logs", width: 172, responsive: 3,
			headerTooltip: "Last 10 at this line. Green supports the selection. Click to see scores.",
			formatter(cell) {
				const row = cell.getRow().getData();
				return paired(row) ? logButton(row) : chartFormatter(cell, { type: "bar" });
			},
			visible: !MOBILE,
		}, ...["szn", "L5", "L10", "L20", "lyr"].map(rateColumn)];
	}

	function details({ name, description, data }, key, scores) {
		const rate = data.hitRates[key];
		// Windows count actual games, even when a push drops out of the percentage.
		const count = r => r ? r.t + r.pushes : 0;
		const end = data.logs.length - (key === "lyr" ? count(data.hitRates.szn) : 0);
		const rows = [];
		for (let i = end - 1; i >= end - count(rate); i--) {
			const [date, opp, scored, allowed] = scores?.[data.scoreKey]?.[i] || [];
			const value = data.logs[i], outcome = result(value, data);
			const score = scored == null || allowed == null ? "—" : scored + "–" + allowed;
			rows.push(`<tr><td>${escapeHtml(date?.slice(5) || "—")}</td>
				<td>${escapeHtml(String(opp || "—").toUpperCase())}</td><td>${score}</td>
				<td>${value}</td><td class="nch-${outcome}">${outcome}</td></tr>`);
		}
		return `<section><strong>${escapeHtml(description)}</strong>
			<div>${percent(rate)} · ${record(rate)}</div>
			${rows.length ? `<table><thead><tr><th>Date</th><th>Opp</th><th>${escapeHtml(name)} score</th><th>Stat</th><th>Result</th></tr></thead>
			<tbody>${rows.join("")}</tbody></table>` : "<p>No games available</p>"}</section>`;
	}

	function openDetails(row, sides) {
		const dialog = document.createElement("dialog");
		dialog.className = "nch-dialog";
		dialog.setAttribute("aria-label", "Team game logs");
		const period = row.prop.match(/^[12]h/)?.[0]?.toUpperCase() || "Full game";
		const stat = /(?:spread|ml)$/.test(row.prop) ? "Scoring margin" : "Points";
		const scores = RES?.teamScores;
		dialog.innerHTML = `<header><strong>${escapeHtml(row.game.toUpperCase())} · ${period}</strong>
			<select aria-label="History window">${Object.entries(windows).map(([k, v]) =>
				`<option value="${k}" ${k==="L10" ? "selected" : ""}>${v}</option>`).join("")}</select>
			<button type="button" aria-label="Close game logs">×</button></header>
			<p>${stat} at the selected line · Latest first · Pushes excluded</p>
			<div class="nch-details" aria-live="polite"></div>`;
		const select = dialog.querySelector("select");
		const paint = () => {
			dialog.querySelector(".nch-details").innerHTML = sides.map(s => details(s, select.value, scores)).join("");
		};
		select.addEventListener("change", paint);
		dialog.querySelector("button").addEventListener("click", () => dialog.close());
		dialog.addEventListener("close", () => dialog.remove(), { once: true });
		paint();
		document.body.append(dialog);
		dialog.showModal();
	}

	function mountCard(row, expanded) {
		const host = document.createElement("section");
		host.className = "nch-card";
		host.setAttribute("aria-label", "Team game logs");
		const header = Object.values(windows).map(v => `<th>${v}</th>`).join("");
		host.innerHTML = `<strong>Last 10 · at this line</strong><table><thead><tr><th>Team</th>${header}</tr></thead>
			<tbody>${teams(row).map(s => `<tr><th>${escapeHtml(s.label)}</th>${Object.keys(windows).map(key =>
				`<td>${percent(s.data.hitRates[key])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
		host.querySelector("table").before(logButton(row));
		expanded.querySelector(".expanded-trends").replaceWith(host);
	}
	return { columns, paired, mountCard };
})();
