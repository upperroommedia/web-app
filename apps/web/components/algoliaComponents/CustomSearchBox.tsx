import { ReactElement, useEffect, useState } from 'react';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme } from '@mui/material/styles';
import { useSearchBox, UseSearchBoxProps } from 'react-instantsearch';

const CustomSearchBox = (props: UseSearchBoxProps & { TextFieldEndAdornment?: ReactElement }) => {
  const { TextFieldEndAdornment, ...searchBoxProps } = props;
  const { query, refine } = useSearchBox(searchBoxProps);
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const [localQuery, setLocalQuery] = useState(query);

  const placeholder = isMobile ? 'Search sermons...' : 'Search for a sermon by name, subtitle, speaker, or description';

  useEffect(() => {
    setLocalQuery(query);
  }, [query]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      refine(localQuery);
    }, 250);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [localQuery, refine]);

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
        fullWidth
        type="search"
        placeholder={placeholder}
        size={isMobile ? 'small' : 'medium'}
        value={localQuery}
        onChange={(e) => {
          setLocalQuery(e.target.value);
        }}
        InputProps={TextFieldEndAdornment ? { endAdornment: TextFieldEndAdornment } : {}}
      />
    </Stack>
  );
};

export default CustomSearchBox;
