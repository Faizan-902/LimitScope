import { useId } from 'react';

export function DeleteProfileButton({ profile, selected, disabled, onConfirm }) {
  const description = useId();
  function confirmDeletion() {
    const message = `Permanently delete “${profile.name}” from LimitScope?\n\nThis also deletes its saved imports, inspection results and client policies. The external API is unaffected. This cannot be undone.`;
    if (window.confirm(message)) onConfirm(profile.id);
  }

  return (
    <button type="button" className="btn-sm delete-profile" disabled={disabled}
      aria-describedby={description} onClick={confirmDeletion}>
      {selected ? 'Delete Profile' : 'Delete'}
      <span hidden id={description}>{profile.name}</span>
    </button>
  );
}
