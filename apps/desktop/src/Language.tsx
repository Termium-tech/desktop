import { useState } from "react";
import { languages, type Preference } from "../../../shared/i18n";
import { setting, system, setLanguage, tr } from "./i18n";

export function Language() {
  const [error, warn] = useState(false);
  return (
    <label className="pref-row pref-language">
      <span>
        {tr("Язык интерфейса")}
        {error && <small role="alert">{tr("Не удалось загрузить язык")}</small>}
      </span>
      <select
        value={setting()}
        aria-label={tr("Язык интерфейса")}
        onChange={async (e) => warn(!(await setLanguage(e.target.value as Preference)))}
      >
        <option value="auto">
          {tr("Автоматически ·") + " "}
          {languages[system()]}
        </option>
        {Object.entries(languages).map(([id, label]) => (
          <option key={id} value={id} lang={id} dir="auto">
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}
