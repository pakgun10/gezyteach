import type { FC } from "hono/jsx";
import { PasswordField } from "./PasswordInput";

type FormInputProps = {
  label: string;
  name: string;
  type?: string;
  value?: string;
  placeholder?: string;
  required?: boolean;
  autofocus?: boolean;
};

export const FormInput: FC<FormInputProps> = ({
  label,
  name,
  type = "text",
  value,
  placeholder,
  required,
  autofocus,
}) => {
  // Field kata sandi selalu dengan tombol mata (PasswordField).
  if (type === "password") {
    return (
      <PasswordField
        id={`gt-field-${name}`}
        label={label}
        name={name}
        placeholder={placeholder}
        autocomplete="current-password"
        required={required}
        autofocus={autofocus}
      />
    );
  }
  return (
    <label class="block mb-4">
      <span class="gt-label">{label}</span>
      <input
        type={type}
        name={name}
        value={value}
        placeholder={placeholder}
        required={required}
        autofocus={autofocus}
        class="gt-input"
      />
    </label>
  );
};
