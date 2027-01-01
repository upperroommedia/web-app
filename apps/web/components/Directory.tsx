import { ReactNode, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import NativeSelect from '@mui/material/NativeSelect';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import useMediaQuery from '@mui/material/useMediaQuery';
import ArrowDownward from '@mui/icons-material/ArrowDownward';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import SearchIcon from '@mui/icons-material/Search';
import { Order } from '../context/types';
import Image from './Image';
import type { ImageType } from '../types/Image';

// Leave room for the permanent navigation drawer as well as the table.
export const useCompactDirectory = (wide = false) =>
  useMediaQuery(wide ? '(max-width: 1439px)' : '(max-width: 1199px)', { noSsr: true });

export const paginationStyles = {
  '& .MuiTablePagination-toolbar': {
    flexWrap: 'wrap',
    justifyContent: 'center',
    px: 1,
    columnGap: 0.75,
    py: 0.5,
  },
  '& .MuiTablePagination-input, & .MuiTablePagination-actions': { mx: 0 },
  '& .MuiTablePagination-spacer': { display: { xs: 'none', sm: 'block' } },
  '& .MuiTablePagination-actions': { whiteSpace: 'nowrap' },
};

export function DirectoryToolbar({
  title,
  search,
  onSearch,
  actions,
  filters,
}: {
  title: string;
  search: string;
  onSearch: (value: string) => void;
  actions?: ReactNode;
  filters?: ReactNode;
}) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 1.25,
        p: { xs: 1.5, sm: 2 },
        '& .MuiButton-root': { minHeight: 40, px: { xs: 1.25, sm: 2 }, whiteSpace: 'nowrap' },
        '& .MuiButton-startIcon': { display: { xs: 'none', sm: 'inline-flex' } },
      }}
    >
      <Typography variant="h6" component="h1" id="tableTitle" sx={{ mr: 'auto' }}>
        {title}
      </Typography>
      <TextField
        placeholder={title === 'Users' ? 'Search name or email' : 'Search ' + title.toLowerCase()}
        inputProps={{ 'aria-label': 'Search ' + title.toLowerCase() }}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
        size="small"
        type="search"
        sx={{ order: { xs: 2, sm: 0 }, flex: { xs: '1 1 100%', sm: '1 1 180px' }, minWidth: 0, maxWidth: { sm: 400 } }}
        InputProps={{
          startAdornment: (
            <InputAdornment position="start">
              <SearchIcon color="action" />
            </InputAdornment>
          ),
        }}
      />
      {filters}
      {actions}
    </Box>
  );
}

export function DirectorySort<K extends string>({
  options,
  field,
  order,
  onChange,
}: {
  options: readonly { id: K; label: string }[];
  field: K;
  order: Order;
  onChange: (field: K, order: Order) => void;
}) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, bgcolor: 'action.hover' }}>
      <Typography variant="body2" color="text.secondary">
        Sort by
      </Typography>
      <NativeSelect
        inputProps={{ 'aria-label': 'Sort by' }}
        disableUnderline
        value={field}
        sx={{ fontSize: '0.9rem', flex: 1, minWidth: 0, '& select': { minHeight: 32 } }}
        onChange={(event) => onChange(event.target.value as K, 'asc')}
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </NativeSelect>
      <IconButton
        aria-label={order === 'asc' ? 'Sort descending' : 'Sort ascending'}
        onClick={() => onChange(field, order === 'asc' ? 'desc' : 'asc')}
        sx={{ minHeight: 44, minWidth: 44 }}
      >
        {order === 'asc' ? <ArrowUpward fontSize="small" /> : <ArrowDownward fontSize="small" />}
      </IconButton>
    </Box>
  );
}

export function DirectoryRows({
  loading,
  empty,
  children,
}: {
  loading: boolean;
  empty: string;
  children: ReactNode[];
}) {
  if (loading)
    return (
      <Box role="status" sx={{ textAlign: 'center', py: 4 }}>
        <CircularProgress size={28} />
      </Box>
    );
  if (!children.length)
    return (
      <Typography align="center" color="text.secondary" sx={{ p: 3, overflowWrap: 'anywhere' }}>
        {empty}
      </Typography>
    );
  return (
    <Box component="ul" aria-labelledby="tableTitle" sx={{ listStyle: 'none', p: 0, m: 0 }}>
      {children}
    </Box>
  );
}

type Artwork = Pick<ImageType, 'id' | 'type' | 'downloadLink' | 'dateAddedMillis' | 'cardPreview'>;
export function DirectoryRow({
  title,
  subtitle,
  images,
  avatar,
  onOpen,
  actions,
  details,
}: {
  title: string;
  subtitle: ReactNode;
  images?: readonly Artwork[];
  avatar?: ReactNode;
  onOpen?: () => void;
  actions?: ReactNode;
  details?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const cover = images?.find((image) => image.type === 'square') ?? images?.[0];
  const extra = images?.filter((image) => image !== cover);
  const identity = (
    <>
      {avatar ?? (
        <Box
          component="span"
          sx={{
            flexShrink: 0,
            width: 44,
            height: 44,
            borderRadius: 1,
            overflow: 'hidden',
            bgcolor: 'action.hover',
            display: 'grid',
            placeItems: 'center',
          }}
        >
          {cover ? (
            <Image src={cover.downloadLink} image={cover} width={44} height={44} alt="" objectFit="cover" />
          ) : (
            title?.trim()[0]?.toUpperCase()
          )}
        </Box>
      )}
      <Box component="span" sx={{ minWidth: 0 }}>
        <Typography
          component="span"
          sx={{
            display: 'block',
            fontWeight: 600,
            color: 'text.primary',
            textDecoration: onOpen ? 'underline' : 'none',
            textUnderlineOffset: '3px',
            textDecorationColor: 'text.disabled',
          }}
        >
          {title}
        </Typography>
        <Typography component="span" variant="body2" color="text.secondary">
          {subtitle}
        </Typography>
      </Box>
    </>
  );
  const row = {
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    width: '100%',
    textAlign: 'left',
    justifyContent: 'flex-start',
    borderRadius: 1,
  };
  return (
    <Box component="li" sx={{ p: 1.5, borderBottom: 1, borderColor: 'divider', overflowWrap: 'anywhere' }}>
      {onOpen ? (
        <ButtonBase onClick={onOpen} sx={{ ...row, '&.Mui-focusVisible': { outline: '2px solid' } }}>
          {identity}
        </ButtonBase>
      ) : (
        <Box sx={row}>{identity}</Box>
      )}
      <Box
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 0.5,
          '&:not(:empty)': { mt: 1 },
        }}
      >
        {(details || Boolean(extra?.length)) && (
          <Button
            size="small"
            aria-expanded={expanded}
            aria-label={(expanded ? 'Hide details for ' : 'Details for ') + title}
            onClick={() => setExpanded(!expanded)}
            sx={{ minHeight: 40, color: 'text.secondary', textDecoration: 'underline', textUnderlineOffset: '3px' }}
          >
            {expanded ? 'Hide details' : 'Details'}
          </Button>
        )}
        {actions}
      </Box>
      {expanded && (
        <Box sx={{ mt: 1, typography: 'body2', color: 'text.secondary' }}>
          {details}
          {extra?.map((image) => (
            <Image
              key={image.type}
              src={image.downloadLink}
              image={image}
              alt={image.type}
              width={80}
              height={48}
              objectFit="contain"
              style={{ marginRight: 8 }}
            />
          ))}
        </Box>
      )}
    </Box>
  );
}
