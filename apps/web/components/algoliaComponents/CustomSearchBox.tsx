import { ReactElement, useEffect, useState } from 'react';
import type { TextFieldProps } from '@mui/material/TextField';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import { useSearchBox, UseSearchBoxProps } from 'react-instantsearch';

type FieldProps = Pick<TextFieldProps, 'value' | 'onChange'> & { TextFieldEndAdornment?: ReactElement };

/** The box alone, also shown while search starts so it never changes size. */
export function SearchBoxField({ TextFieldEndAdornment, ...field }: FieldProps) {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  return (
    <Stack
      sx={{
        pt: { xs: 0.5, sm: 1 },
        px: { xs: 0, sm: 1 },
        maxWidth: '1200px',
        width: 1,
      }}
    >
      <TextField
        {...field}
        fullWidth
        type="search"
        placeholder={isMobile ? 'Search sermons...' : 'Search for a sermon by name, subtitle, speaker, or description'}
        size={isMobile ? 'small' : 'medium'}
        InputProps={TextFieldEndAdornment ? { endAdornment: TextFieldEndAdornment } : {}}
      />
    </Stack>
  );
}

const CustomSearchBox = (props: UseSearchBoxProps & { TextFieldEndAdornment?: ReactElement }) => {
  const { TextFieldEndAdornment, ...searchBoxProps } = props;
  const { query, refine } = useSearchBox(searchBoxProps);
  const [localQuery, setLocalQuery] = useState(query);

  useEffect(() => {
    setLocalQuery(query);
  }, [query]);

  useEffect(() => {
    // Searching again for the same words would also return to page 1.
    if (localQuery === query) return;
    const timeoutId = window.setTimeout(() => {
      refine(localQuery);
    }, 250);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [localQuery, query, refine]);

  return (
    <SearchBoxField
      value={localQuery}
      onChange={(e) => {
        setLocalQuery(e.target.value);
      }}
      TextFieldEndAdornment={TextFieldEndAdornment}
    />
  );
};

export default CustomSearchBox;
